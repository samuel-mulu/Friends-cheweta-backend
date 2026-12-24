import * as crypto from 'node:crypto';
import { decideBotAction } from '../../../practice/bot-driver.service';
import { LUDO_GAME } from '../../../realtime/ludo/ludo.definition';
import { chooseTimeoutMove } from '../../../realtime/timeout/timeout-move-chooser';
import { CryptoDiceProvider, DiceProvider, FixedDiceProvider, SeededDiceProvider } from '../dice';
import {
  ENTRY_SIX_TICKETS,
  ENTRY_TICKETS,
  LUDO_TURN_RULES,
  LudoMatchPhase,
  LudoRulesVersion,
  LudoTokenState,
  assertValidLudoState,
  entryFace,
} from '../domain';
import { HeuristicBot, RandomBot, replayLudoSimulation, simulateLudoMatch } from '../simulation';
import { LudoMatchRuntime, LudoRuntimeEvent, LudoRuntimeEventType as T } from './index';

jest.mock('node:crypto', () => ({ ...jest.requireActual('node:crypto') }));

/**
 * Help to get the first token out (ludo.entry-odds.ts) on the real runtime.
 * Two players: red (p1, starts at global square 0) and yellow (p2, 26).
 */
const VARIANTS: LudoRulesVersion[] = [
  'LUDO_CLASSIC_V3',
  'LUDO_NO_CAPTURE_V1',
  'LUDO_MISSED_CAPTURE_V1',
];
type Pos = 'BASE' | 'HOME' | number;

/** Fixed faces, remembering how each was asked for: 'fair' or the six tickets. */
class SpyDice implements DiceProvider {
  readonly asked: ('fair' | number)[] = [];
  constructor(readonly faces: number[]) {}
  private next(): number {
    const face = this.faces.shift();
    if (face === undefined) throw new Error('NO_MORE_FACES');
    return face;
  }
  roll(): number {
    this.asked.push('fair');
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
  /** Positions set on the board: those players have a token out (no help left). */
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
    { tokensToWin: o.goal ?? 4 },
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

describe('entry help: the published odds', () => {
  it('are 1/6, 1/6, 20%, 25%, 30%, 35%, then 40%: rising, never certain', () => {
    expect(ENTRY_SIX_TICKETS.map((t) => t / ENTRY_TICKETS)).toEqual([
      1 / 6,
      1 / 6,
      0.2,
      0.25,
      0.3,
      0.35,
      0.4,
    ]);
  });

  it.each([...ENTRY_SIX_TICKETS])(
    '%i of 600 tickets: exactly that many sixes, 1 to 5 equally often',
    (tickets) => {
      const faces = [0, 0, 0, 0, 0, 0, 0];
      for (let ticket = 0; ticket < ENTRY_TICKETS; ticket += 1)
        faces[entryFace(ticket, tickets)] += 1;
      const other = (ENTRY_TICKETS - tickets) / 5;
      expect(faces).toEqual([0, other, other, other, other, other, tickets]);
      expect(entryFace(tickets - 1, tickets)).toBe(6);
      expect(entryFace(tickets, tickets)).toBe(1);
    },
  );

  it('the live die draws one secure ticket per entry roll; the fair die is untouched', () => {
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

  it('a recorded match replays: FixedDiceProvider gives entry rolls their recorded face', () => {
    expect(new FixedDiceProvider([6, 2]).rollEntry(240)).toBe(6);
  });
});

describe('entry help: new and older matches', () => {
  it('a new match starts everyone at 0 misses and is labelled for audit', () => {
    const { game: g } = LUDO_GAME.create('m1', ['p1', 'p2', 'p3'], 'LUDO_CLASSIC_V3', {});
    expect(g.entryMisses).toEqual({ p1: 0, p2: 0, p3: 0 });
    expect(g.yardTries).toBeUndefined();
    expect(LUDO_TURN_RULES).toBe('TRADITIONAL_ENTRY_HELP');
  });

  it('a match created before the help (no counter) keeps a fair die', () => {
    const { rt } = setup({ faces: [] });
    const state = rt.getState();
    delete state.game.entryMisses;
    const dice = new SpyDice(Array<number>(10).fill(3));
    const older = LudoMatchRuntime.restore(state, dice);
    for (let i = 0; i < 10; i += 1) expect(roll(older)[0]).not.toHaveProperty('sixTickets');
    expect(dice.asked).toEqual(Array(10).fill('fair'));
    expect(game(older)).not.toHaveProperty('entryMisses');
  });

  it('a broken counter is refused', () => {
    const base = () => setup({ faces: [] }).rt.getState().game;
    expect(() => assertValidLudoState(base())).not.toThrow();
    for (const misses of [-1, 7, 1.5])
      expect(() => assertValidLudoState({ ...base(), entryMisses: { p1: misses } })).toThrow(
        'Invalid entry misses.',
      );
    expect(() => assertValidLudoState({ ...base(), entryMisses: { x: 0 } })).toThrow('unknown');
  });

  it('a counter left on a player with a token out is dropped at their roll: fair die', () => {
    const { rt } = setup({ faces: [], tokens: { p1: [10] } });
    const state = rt.getState();
    state.game.entryMisses = { p1: 5, p2: 0 };
    const dice = new SpyDice([3]);
    const restored = LudoMatchRuntime.restore(state, dice);
    expect(roll(restored)[0]).not.toHaveProperty('sixTickets');
    expect(dice.asked).toEqual(['fair']);
    expect(game(restored).entryMisses).toEqual({ p2: 0 });
  });
});

describe('entry help: before the first token is out', () => {
  it('the starting rolls (who goes first) are fair', () => {
    expect(setup({ faces: [] }).starting.asked).toEqual(['fair', 'fair']);
  });

  it.each([1, 2, 3, 4, 5])('a %i never enters: counted, and the turn passes', (face) => {
    const { rt } = setup({ faces: [face] });
    const events = roll(rt);
    expect(events[0]).toMatchObject({ type: T.DICE_ROLLED, diceValue: face, sixTickets: 100 });
    expect(types(events)).toEqual([T.DICE_ROLLED, T.NO_LEGAL_MOVE, T.TURN_STARTED]);
    expect(extraRolls(events)).toHaveLength(0); // still one roll per turn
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

  it('red gets out at once and plays a fair die; yellow misses 1, 5, 3, then rolls at 25%', () => {
    const { rt, dice } = setup({ faces: [6, 2, 1, 2, 5, 2, 3, 2, 4] });
    roll(rt);
    move(rt, 'RED-1');
    for (let i = 0; i < 8; i += 1) roll(rt);
    expect(dice.asked).toEqual([100, 'fair', 100, 'fair', 100, 'fair', 120, 'fair', 150]);
    expect(game(rt).currentPlayerId).toBe('p1');
  });

  it('a six blocked at the start square: no miss, and its bonus roll is fair', () => {
    // Two yellow tokens at progress 26 block red's start square.
    const { rt, dice } = setup({ tokens: { p2: [26, 26] }, faces: [3, 1, 6, 4] });
    roll(rt); // red misses once
    roll(rt); // yellow rolls 1: two tokens could move
    move(rt, 'YELLOW-1');
    const state = rt.getState();
    state.game.players.find((p) => p.userId === 'p2')!.tokens[0].progress = 26;
    const blocked = LudoMatchRuntime.restore(state, dice);
    const six = roll(blocked);
    expect(types(six)).toContain(T.NO_LEGAL_MOVE);
    expect(extraRolls(six)[0]?.reasons).toEqual(['SIX']);
    expect(game(blocked).entryMisses).toEqual({ p1: 1 });
    roll(blocked); // the bonus roll: 4
    expect(dice.asked).toEqual([100, 'fair', 100, 'fair']);
    expect(game(blocked)).toMatchObject({ currentPlayerId: 'p2', entryMisses: { p1: 1 } });
  });

  it('blocked six, blocked six, third six: the turn ends, the odds wait', () => {
    const { rt, dice } = setup({ tokens: { p2: [26, 26] }, faces: [6, 6, 6] });
    roll(rt);
    roll(rt);
    expect(types(roll(rt))).toContain(T.THIRD_SIX_FORFEITED);
    expect(dice.asked).toEqual([100, 'fair', 'fair']);
    expect(game(rt)).toMatchObject({ currentPlayerId: 'p2', entryMisses: { p1: 0 } });
  });
});

describe('entry help: ends for good with the first token out', () => {
  it('a six enters, earns one fair roll, and only that player loses the help', () => {
    const { rt, dice } = setup({ faces: [6, 6, 6] });
    roll(rt);
    expect(game(rt).entryMisses).toEqual({ p1: 0, p2: 0 }); // not yet: the move decides
    const entered = move(rt, 'RED-1');
    expect(extraRolls(entered)[0]?.reasons).toEqual(['SIX']);
    expect(game(rt).entryMisses).toEqual({ p2: 0 });
    expect(roll(rt)[0]).not.toHaveProperty('sixTickets');
    expect(extraRolls(move(rt, 'RED-1'))).toHaveLength(1);
    expect(types(roll(rt))).toContain(T.THIRD_SIX_FORFEITED);
    expect(dice.asked).toEqual([100, 'fair', 'fair']);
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
    roll(next); // yellow's bonus: 2
    expect(game(next).players[0].tokens.every((t) => t.state === 'BASE')).toBe(true);
    expect(roll(next)[0]).not.toHaveProperty('sixTickets'); // red, all in the yard again
    expect(dice.asked).toEqual(Array(4).fill('fair'));
    expect(game(next).entryMisses).toEqual({});
  });

  it('a token home with the rest in the yard does not bring it back', () => {
    const { rt, dice } = setup({
      tokens: { p1: [54, 'BASE', 'BASE', 'BASE'] },
      faces: [2, 3, 1, 3],
    });
    expect(extraRolls(roll(rt))[0]?.reasons).toEqual(['HOME']);
    roll(rt); // the home bonus, all others in the yard
    roll(rt); // yellow, no token out yet: helped
    roll(rt); // red again
    expect(dice.asked).toEqual(['fair', 'fair', 100, 'fair']);
  });
});

describe('entry help: the same for everyone, through recovery and replay', () => {
  it('a person, a bot and a timeout ask for the same roll and get the same odds', () => {
    const { rt } = setup({ faces: [2, 2, 2, 2, 2, 2] });
    for (let i = 0; i < 6; i += 1) roll(rt); // three misses each, p1 to roll
    const state = rt.getState();
    expect(decideBotAction(state, new Map([['p1', 'HARD' as never]]))).toEqual({
      playerId: 'p1',
      type: 'ROLL_DICE',
    });
    expect(LUDO_GAME.autoCommand(state, 'p1')).toEqual({ type: 'ROLL_DICE' });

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

  it('a resignation before getting out leaves a valid match for the others', () => {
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
          matchId: `eh-${rules}-${players}-${goal}`,
          playerIds: ids,
          bots: Object.fromEntries(
            ids.map((id, i) => [
              id,
              i % 2 ? new RandomBot(goal * 9 + i) : new HeuristicBot(goal + i),
            ]),
          ),
          rulesVersion: rules,
          tokensToWin: goal,
        });
        expect(result.finalState.phase).toBe(LudoMatchPhase.FINISHED);
        expect(() => replayLudoSimulation(result)).not.toThrow();
      }
    },
  );
});
