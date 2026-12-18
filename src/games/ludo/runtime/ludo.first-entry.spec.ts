import * as crypto from 'node:crypto';
import { decideBotAction } from '../../../practice/bot-driver.service';
import { LUDO_GAME, previewLudoMoves } from '../../../realtime/ludo/ludo.definition';
import { chooseTimeoutMove } from '../../../realtime/timeout/timeout-move-chooser';
import { CryptoDiceProvider, DiceProvider, FixedDiceProvider, SeededDiceProvider } from '../dice';
import {
  ENTRY_TICKETS,
  FIRST_ENTRY_SIX_TICKETS,
  FIRST_ENTRY_V1,
  LUDO_RULESETS,
  LudoMatchPhase,
  LudoRulesVersion,
  LudoRulesetId,
  LudoTokenState,
  LudoTurnPhase,
  assertValidLudoState,
  entryFace,
  isLudoRuleset,
} from '../domain';
import { HeuristicBot, RandomBot, replayLudoSimulation, simulateLudoMatch } from '../simulation';
import { LudoMatchRuntime, LudoRuntimeEvent, LudoRuntimeEventType as T } from './index';

jest.mock('node:crypto', () => ({ ...jest.requireActual('node:crypto') }));

/**
 * FIRST_ENTRY_V1 (free-practice experiment) on the real runtime. Two players:
 * red (p1, starts at global square 0) and yellow (p2, 26).
 */
const VARIANTS: LudoRulesVersion[] = [
  'LUDO_CLASSIC_V3',
  'LUDO_NO_CAPTURE_V1',
  'LUDO_MISSED_CAPTURE_V1',
];
type Pos = 'BASE' | 'HOME' | number;

/** Fixed faces, remembering how each was asked for: 'uniform' or the six tickets. */
class SpyDice implements DiceProvider {
  readonly asked: ('uniform' | number)[] = [];
  constructor(readonly faces: number[]) {}
  private next(): number {
    const face = this.faces.shift();
    if (face === undefined) throw new Error('NO_MORE_FACES');
    return face;
  }
  roll(): number {
    this.asked.push('uniform');
    return this.next();
  }
  rollEntry(sixTickets: number): number {
    this.asked.push(sixTickets);
    return this.next();
  }
}

function setup(o: {
  faces: number[];
  players?: number;
  rules?: LudoRulesVersion;
  goal?: number;
  ruleset?: LudoRulesetId;
  /** Positions set on the board: those players have entered (no protection left). */
  tokens?: Record<string, Pos[]>;
}) {
  const ids = ['p1', 'p2', 'p3', 'p4'].slice(0, o.players ?? 2);
  const starting = new SpyDice(ids.map((_, i) => (i === 0 ? 6 : 1)));
  const opening = new LudoMatchRuntime(
    'm1',
    ids,
    starting,
    undefined,
    o.rules ?? 'LUDO_CLASSIC_V3',
    { tokensToWin: o.goal ?? 4, ruleset: o.ruleset ?? FIRST_ENTRY_V1 },
  );
  ids.forEach((playerId, expectedVersion) =>
    opening.execute({
      type: 'ROLL_FOR_START',
      commandId: `s-${playerId}`,
      playerId,
      expectedVersion,
    }),
  );
  const state = opening.getState();
  for (const player of state.game.players) {
    const positions = o.tokens?.[player.userId];
    if (!positions) continue;
    delete state.game.entryMisses?.[player.userId];
    positions.forEach((pos, i) =>
      Object.assign(
        player.tokens[i],
        pos === 'BASE'
          ? { state: LudoTokenState.BASE, progress: -1 }
          : pos === 'HOME'
            ? { state: LudoTokenState.FINISHED, progress: 56 }
            : {
                state: pos <= 50 ? LudoTokenState.ACTIVE : LudoTokenState.HOME_PATH,
                progress: pos,
              },
      ),
    );
  }
  const dice = new SpyDice(o.faces);
  return { rt: LudoMatchRuntime.restore(state, dice), dice, starting };
}

const game = (rt: LudoMatchRuntime) => rt.getState().game;
const types = (events: LudoRuntimeEvent[]) => events.map((e) => e.type);
const act = (
  rt: LudoMatchRuntime,
  body: { type: 'ROLL_DICE' } | { type: 'MOVE_TOKEN'; tokenId: string },
) =>
  rt.execute({
    ...body,
    commandId: `c-${game(rt).version}`,
    playerId: game(rt).currentPlayerId!,
    expectedVersion: game(rt).version,
  }).events;
const roll = (rt: LudoMatchRuntime) => act(rt, { type: 'ROLL_DICE' });
const move = (rt: LudoMatchRuntime, tokenId: string) => act(rt, { type: 'MOVE_TOKEN', tokenId });
const extraRolls = (events: LudoRuntimeEvent[]) =>
  events.filter((e) => e.type === T.EXTRA_ROLL_GRANTED);

describe('FIRST_ENTRY_V1: the published odds', () => {
  it('are 1/6, 1/6, 20%, 25%, 30%, 35%, then 40%: rising, never certain', () => {
    expect(FIRST_ENTRY_SIX_TICKETS.map((t) => t / ENTRY_TICKETS)).toEqual([
      1 / 6,
      1 / 6,
      0.2,
      0.25,
      0.3,
      0.35,
      0.4,
    ]);
  });

  it.each([...FIRST_ENTRY_SIX_TICKETS])(
    '%i of 600 tickets: exactly that many sixes, 1 to 5 equally often',
    (tickets) => {
      const faces = [0, 0, 0, 0, 0, 0, 0];
      for (let ticket = 0; ticket < ENTRY_TICKETS; ticket += 1)
        faces[entryFace(ticket, tickets)] += 1;
      const other = (ENTRY_TICKETS - tickets) / 5;
      expect(faces).toEqual([0, other, other, other, other, other, tickets]);
      // Both sides of the boundary.
      expect(entryFace(tickets - 1, tickets)).toBe(6);
      expect(entryFace(tickets, tickets)).toBe(1);
    },
  );

  it('the live die draws one secure ticket per entry roll; the uniform die is untouched', () => {
    const randomInt = jest.spyOn(crypto, 'randomInt');
    try {
      randomInt.mockImplementationOnce(() => 119);
      randomInt.mockImplementationOnce(() => 120);
      const dice = new CryptoDiceProvider();
      expect([dice.rollEntry(120), dice.rollEntry(120)]).toEqual([6, 1]);
      expect(randomInt.mock.calls).toEqual([[600], [600]]);
      dice.roll();
      expect(randomInt).toHaveBeenLastCalledWith(1, 7);
      expect(randomInt).toHaveBeenCalledTimes(3);
    } finally {
      randomInt.mockRestore();
    }
  });

  it('live and seeded draws follow the odds', () => {
    for (const dice of [new CryptoDiceProvider(), new SeededDiceProvider('entry-odds')]) {
      for (const tickets of [100, 150, 240]) {
        const n = 20_000;
        let sixes = 0;
        for (let i = 0; i < n; i += 1) sixes += Number(dice.rollEntry(tickets) === 6);
        const p = tickets / ENTRY_TICKETS;
        // Six standard deviations: a false alarm is about one in a billion.
        expect(Math.abs(sixes / n - p)).toBeLessThan(6 * Math.sqrt((p * (1 - p)) / n));
      }
    }
  });
});

describe('FIRST_ENTRY_V1: the match stores its rules', () => {
  it('one roll per turn, every token in the yard, nobody has missed yet', () => {
    const { game: g } = LUDO_GAME.create('m1', ['p1', 'p2', 'p3'], 'LUDO_CLASSIC_V3', {
      ruleset: FIRST_ENTRY_V1,
    });
    expect(g.turnRules).toEqual({ ruleset: FIRST_ENTRY_V1 });
    expect(g.yardTries).toBe(1);
    expect(g.entryMisses).toEqual({ p1: 0, p2: 0, p3: 0 });
  });

  it('is a stored rule set, but not one live matches can be configured with', () => {
    expect(isLudoRuleset(FIRST_ENTRY_V1)).toBe(true);
    expect(LUDO_RULESETS).toEqual(['LEGACY', 'TRADITIONAL']);
  });

  it.each(['LEGACY', 'TRADITIONAL'] as const)('%s never uses entry odds', (ruleset) => {
    const { rt, dice } = setup({ ruleset, faces: Array<number>(12).fill(3) });
    for (let i = 0; i < 12; i += 1) {
      expect(roll(rt)[0]).not.toHaveProperty('sixTickets');
    }
    expect(dice.asked).toEqual(Array(12).fill('uniform'));
    expect(game(rt)).not.toHaveProperty('entryMisses');
  });

  it('a broken state is refused', () => {
    const base = () => setup({ faces: [] }).rt.getState().game;
    expect(() => assertValidLudoState(base())).not.toThrow();
    for (const misses of [-1, 7, 1.5])
      expect(() => assertValidLudoState({ ...base(), entryMisses: { p1: misses } })).toThrow(
        'Invalid entry misses.',
      );
    expect(() => assertValidLudoState({ ...base(), entryMisses: { x: 0 } })).toThrow('unknown');
    expect(() => assertValidLudoState({ ...base(), entryMisses: undefined })).toThrow('rule set');
    expect(() =>
      assertValidLudoState({ ...base(), turnRules: { ruleset: 'TRADITIONAL' } }),
    ).toThrow('rule set');
    const entered = base();
    Object.assign(entered.players[0].tokens[0], { state: LudoTokenState.ACTIVE, progress: 3 });
    expect(() => assertValidLudoState(entered)).toThrow('already entered');
  });
});

describe('FIRST_ENTRY_V1: before the first token is out', () => {
  it('the starting rolls are uniform', () => {
    expect(setup({ faces: [] }).starting.asked).toEqual(['uniform', 'uniform']);
  });

  it.each([1, 2, 3, 4, 5])('a %i never enters: kept, counted, and the turn passes', (face) => {
    const { rt } = setup({ faces: [face] });
    const events = roll(rt);
    expect(events[0]).toMatchObject({ type: T.DICE_ROLLED, diceValue: face, sixTickets: 100 });
    expect(types(events)).toEqual([T.DICE_ROLLED, T.NO_LEGAL_MOVE, T.TURN_STARTED]);
    expect(extraRolls(events)).toHaveLength(0); // no free yard attempts
    expect(game(rt)).toMatchObject({ currentPlayerId: 'p2', entryMisses: { p1: 1, p2: 0 } });
    expect(game(rt).players[0].tokens.every((t) => t.state === 'BASE')).toBe(true);
  });

  it('each player has their own odds, rising with their own misses and capped at 40%', () => {
    const { rt, dice } = setup({ faces: Array<number>(18).fill(2) });
    for (let i = 0; i < 18; i += 1) roll(rt);
    const ladder = [100, 100, 120, 150, 180, 210, 240, 240, 240];
    expect(dice.asked).toEqual(ladder.flatMap((t) => [t, t]));
    expect(game(rt).entryMisses).toEqual({ p1: 6, p2: 6 });
  });

  it('the example from the brief: B misses 1, 5, 3, then rolls at 25%', () => {
    // A enters at once and plays on; B is p2.
    const { rt, dice } = setup({ faces: [6, 2, 1, 2, 5, 2, 3, 2, 4] });
    roll(rt);
    move(rt, 'RED-1');
    for (let i = 0; i < 8; i += 1) roll(rt);
    expect(dice.asked).toEqual([
      100,
      'uniform',
      100,
      'uniform',
      100,
      'uniform',
      120,
      'uniform',
      150,
    ]);
    expect(game(rt).currentPlayerId).toBe('p1'); // still no six: the turn passes
  });

  it('a six blocked at the entry: no miss, and its bonus roll is uniform', () => {
    // Two yellow tokens at progress 26 block red's start square.
    const { rt, dice } = setup({ tokens: { p2: [26, 26] }, faces: [3, 1, 6, 4] });
    roll(rt); // red misses once
    roll(rt); // yellow rolls 1: two tokens could move
    move(rt, 'YELLOW-1');
    // The blockade is gone; put it back as a fixture.
    const state = rt.getState();
    state.game.players.find((p) => p.userId === 'p2')!.tokens[0].progress = 26;
    const blocked = LudoMatchRuntime.restore(state, dice);
    const six = roll(blocked);
    expect(types(six)).toContain(T.NO_LEGAL_MOVE);
    expect(extraRolls(six)[0]?.reasons).toEqual(['SIX']);
    expect(game(blocked).entryMisses).toEqual({ p1: 1 });
    roll(blocked); // the bonus roll: 4
    expect(dice.asked).toEqual([100, 'uniform', 100, 'uniform']);
    expect(game(blocked)).toMatchObject({ currentPlayerId: 'p2', entryMisses: { p1: 1 } });
  });

  it('blocked six, blocked six, third six: the turn ends, the odds wait', () => {
    const { rt, dice } = setup({ tokens: { p2: [26, 26] }, faces: [6, 6, 6] });
    roll(rt);
    roll(rt);
    expect(types(roll(rt))).toContain(T.THIRD_SIX_FORFEITED);
    expect(dice.asked).toEqual([100, 'uniform', 'uniform']);
    expect(game(rt)).toMatchObject({ currentPlayerId: 'p2', entryMisses: { p1: 0 } });
  });
});

describe('FIRST_ENTRY_V1: the protection ends for good with the first token out', () => {
  it('a six enters, earns one uniform roll, and only that player loses the protection', () => {
    const { rt, dice } = setup({ faces: [6, 6, 6] });
    roll(rt);
    expect(game(rt).entryMisses).toEqual({ p1: 0, p2: 0 }); // not yet: the move decides
    const entered = move(rt, 'RED-1');
    expect(extraRolls(entered)[0]?.reasons).toEqual(['SIX']);
    expect(game(rt).entryMisses).toEqual({ p2: 0 });
    const second = roll(rt);
    expect(second[0]).not.toHaveProperty('sixTickets');
    expect(extraRolls(move(rt, 'RED-1'))).toHaveLength(1); // the second six too
    expect(types(roll(rt))).toContain(T.THIRD_SIX_FORFEITED);
    expect(dice.asked).toEqual([100, 'uniform', 'uniform']);
  });

  it('losing the last token on the board does not bring it back', () => {
    const { rt, dice } = setup({
      tokens: { p1: [40], p2: [10, 'BASE', 'BASE', 'BASE'] },
      faces: [1, 4, 2, 3],
    });
    roll(rt); // red 40 -> 41
    const yellow = rt.getState();
    yellow.game.players.find((p) => p.userId === 'p2')!.tokens[0].progress = 11; // square 37
    const next = LudoMatchRuntime.restore(yellow, dice);
    const capture = roll(next); // 37 + 4 = 41: red is sent home
    expect(types(capture)).toContain(T.TOKEN_CAPTURED);
    expect(extraRolls(capture)[0]?.reasons).toEqual(['CAPTURE']);
    roll(next); // yellow's bonus: 2
    expect(game(next).players[0].tokens.every((t) => t.state === 'BASE')).toBe(true);
    const again = roll(next); // red, all in the yard again
    expect(again[0]).not.toHaveProperty('sixTickets');
    expect(dice.asked).toEqual(Array(4).fill('uniform'));
    expect(game(next).entryMisses).toEqual({});
  });

  it('a token home with the rest in the yard does not bring it back', () => {
    const { rt, dice } = setup({
      tokens: { p1: [54, 'BASE', 'BASE', 'BASE'] },
      faces: [2, 3, 1, 3],
    });
    expect(extraRolls(roll(rt))[0]?.reasons).toEqual(['HOME']);
    roll(rt); // the home bonus, all others in the yard
    roll(rt); // yellow, not entered yet: protected
    roll(rt); // red again
    expect(dice.asked).toEqual(['uniform', 'uniform', 100, 'uniform']);
  });

  it('the winning move ends the match without a roll', () => {
    const { rt } = setup({ goal: 1, tokens: { p1: [50] }, faces: [6] });
    roll(rt);
    const events = move(rt, 'RED-1');
    expect(extraRolls(events)).toHaveLength(0);
    expect(game(rt)).toMatchObject({ phase: LudoMatchPhase.FINISHED, winnerOrder: ['p1', 'p2'] });
  });

  it('six + capture is still one roll', () => {
    const { rt } = setup({ tokens: { p1: [10], p2: [42] }, faces: [6] });
    roll(rt);
    expect(extraRolls(move(rt, 'RED-1')).map((e) => e.reasons)).toEqual([['SIX', 'CAPTURE']]);
  });
});

describe('FIRST_ENTRY_V1: the same for everyone, through recovery and replay', () => {
  it('a person, a bot and a timeout ask for the same roll and get the same odds', () => {
    const { rt } = setup({ faces: [2, 2, 2, 2, 2, 2] });
    for (let i = 0; i < 6; i += 1) roll(rt); // three misses each, p1 to roll
    const state = rt.getState();
    const bot = decideBotAction(state, new Map([['p1', 'HARD' as any]]));
    const timeout = LUDO_GAME.autoCommand(state, 'p1');
    expect(bot).toEqual({ playerId: 'p1', type: 'ROLL_DICE' });
    expect(timeout).toEqual({ type: 'ROLL_DICE' });

    const results = ['person', 'bot:m1', 'timeout:auto:m1'].map((commandId) => {
      const dice = new SpyDice([6]);
      const result = LudoMatchRuntime.restore(state, dice).execute({
        type: 'ROLL_DICE',
        commandId,
        playerId: 'p1',
        expectedVersion: state.game.version,
      });
      return { asked: dice.asked, state: result.state, events: result.events };
    });
    expect(results[0].asked).toEqual([150]);
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    const g = results[0].state.game;
    expect(g.legalTokenIds).toContain(chooseTimeoutMove(g, 'p1'));
  });

  it('a stored state (JSON) restores with the same odds; the caller copy is not changed', () => {
    const { rt } = setup({ faces: [1, 1, 1, 1, 1] });
    for (let i = 0; i < 4; i += 1) roll(rt);
    const stored = JSON.stringify(rt.getState());
    const copy = JSON.parse(stored);
    const dice = new SpyDice([5]);
    const restored = LudoMatchRuntime.restore(copy, dice);
    roll(restored);
    expect(dice.asked).toEqual([120]);
    expect(game(restored).entryMisses).toEqual({ p1: 3, p2: 2 });
    expect(JSON.stringify(copy)).toBe(stored);
  });

  it('a resignation before entering leaves a valid match for the others', () => {
    const { rt, dice } = setup({ players: 3, faces: [2, 2] });
    rt.execute({
      type: 'RESIGN',
      commandId: 'x',
      playerId: 'p1',
      expectedVersion: game(rt).version,
    });
    roll(rt);
    roll(rt);
    expect(dice.asked).toEqual([100, 100]);
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it.each(VARIANTS.flatMap((rules) => [2, 3, 4].map((players) => [rules, players] as const)))(
    '%s, %i players, goals 1 to 4: full matches finish and replay exactly',
    (rules, players) => {
      const ids = ['p1', 'p2', 'p3', 'p4'].slice(0, players);
      for (const goal of [1, 2, 3, 4]) {
        const result = simulateLudoMatch({
          matchId: `fe-${rules}-${players}-${goal}`,
          playerIds: ids,
          bots: Object.fromEntries(
            ids.map((id, i) => [
              id,
              i % 2 ? new RandomBot(goal * 9 + i) : new HeuristicBot(goal + i),
            ]),
          ),
          rulesVersion: rules,
          tokensToWin: goal,
          ruleset: FIRST_ENTRY_V1,
        });
        expect(result.finalState.phase).toBe(LudoMatchPhase.FINISHED);
        expect(result.finalState.turnRules).toEqual({ ruleset: FIRST_ENTRY_V1 });
        expect(() => replayLudoSimulation(result)).not.toThrow();
      }
    },
  );
});

describe('a resignation while someone else is choosing a token (every rule set)', () => {
  // Red 1/10/20, two green at 42 (square 3: a blockade), yellow in the yard; red rolled 3.
  const choosing = (ruleset: LudoRulesetId) => {
    const { rt } = setup({
      ruleset,
      players: 3,
      tokens: { p1: [1, 10, 20], p2: [42, 42] },
      faces: [3],
    });
    roll(rt);
    expect(game(rt).legalTokenIds).toEqual(['RED-2', 'RED-3']);
    return rt;
  };
  const resign = (rt: LudoMatchRuntime, playerId: string) =>
    rt.execute({ type: 'RESIGN', commandId: 'r', playerId, expectedVersion: game(rt).version })
      .events;

  it.each(['LEGACY', 'TRADITIONAL', FIRST_ENTRY_V1] as const)(
    '%s: the blockade is gone, so the choices, the previews and the move agree',
    (ruleset) => {
      const rt = choosing(ruleset);
      const events = resign(rt, 'p2');
      expect(types(events)).toEqual([T.PLAYER_RESIGNED]); // no new clock
      expect(game(rt)).toMatchObject({
        currentPlayerId: 'p1',
        turnPhase: LudoTurnPhase.WAITING_FOR_MOVE,
        diceValue: 3,
        legalTokenIds: ['RED-1', 'RED-2', 'RED-3'],
      });
      const previews = previewLudoMoves(rt.getState());
      expect(previews.map((m) => m.tokenId)).toEqual(game(rt).legalTokenIds);
      expect(events[0].legalMoves).toEqual(previews);
      move(rt, 'RED-1'); // was ILLEGAL_LUDO_MOVE
      expect(game(rt).players[0].tokens[0].progress).toBe(4);
    },
  );

  it('nothing is added when no one is choosing, or when the chooser leaves', () => {
    const waiting = setup({ players: 3, faces: [] }).rt;
    expect(resign(waiting, 'p2')[0]).not.toHaveProperty('legalMoves');
    const rt = choosing('TRADITIONAL');
    const events = resign(rt, 'p1');
    expect(events[0]).not.toHaveProperty('legalMoves');
    expect(game(rt)).toMatchObject({ currentPlayerId: 'p2', legalTokenIds: [], diceValue: null });
  });

  it('a recorded match replays: FixedDiceProvider gives entry rolls their recorded face', () => {
    expect(new FixedDiceProvider([6, 2]).rollEntry(240)).toBe(6);
  });
});
