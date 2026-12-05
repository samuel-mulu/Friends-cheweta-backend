import { FixedDiceProvider, SeededDiceProvider } from '../dice';
import {
  LudoMatchPhase,
  LudoRulesVersion,
  LudoTokenState,
  LudoTurnPhase,
  createInitialLudoState,
} from '../domain';
import { LudoMatchRuntime, LudoRuntimeEvent, LudoRuntimeEventType as T } from './index';
import { HeuristicBot, RandomBot, replayLudoSimulation, simulateLudoMatch } from '../simulation';
import { chooseTimeoutMove } from '../../../realtime/timeout/timeout-move-chooser';
import { decideBotAction } from '../../../practice/bot-driver.service';
import { LUDO_GAME } from '../../../realtime/ludo/ludo.definition';

/**
 * TRADITIONAL rule set (classic Ludo, one roll per turn) on the real runtime
 * with fixed dice. Colours: 2 players = red (p1) / yellow (p2); 3 = red /
 * green / yellow; 4 = red / green / yellow / blue. Red starts at global
 * square 0, green 13, yellow 26, blue 39; a token's global square is
 * (start + progress) % 52.
 */
type Pos = 'BASE' | 'HOME' | number;
type Setup = {
  players?: number;
  rules?: LudoRulesVersion;
  goal?: number;
  ruleset?: 'TRADITIONAL' | 'LEGACY';
  tokens?: Record<string, Pos[]>;
  starter?: string;
  dice: number[];
};

const VARIANTS = ['LUDO_CLASSIC_V3', 'LUDO_NO_CAPTURE_V1', 'LUDO_MISSED_CAPTURE_V1'] as const;

function setup(o: Setup): LudoMatchRuntime {
  const ids = ['p1', 'p2', 'p3', 'p4'].slice(0, o.players ?? 2);
  const starter = o.starter ?? 'p1';
  const start = new LudoMatchRuntime(
    'm1',
    ids,
    new FixedDiceProvider(ids.map((id) => (id === starter ? 6 : 1))),
    undefined,
    o.rules ?? 'LUDO_CLASSIC_V3',
    { tokensToWin: o.goal ?? 4, ruleset: o.ruleset ?? 'TRADITIONAL' },
  );
  for (const id of ids) {
    start.execute({
      type: 'ROLL_FOR_START',
      commandId: `s-${id}`,
      playerId: id,
      expectedVersion: start.getState().game.version,
    });
  }
  const state = start.getState();
  for (const player of state.game.players) {
    (o.tokens?.[player.userId] ?? []).forEach((pos, i) => {
      const token = player.tokens[i];
      if (pos === 'BASE') Object.assign(token, { state: LudoTokenState.BASE, progress: -1 });
      else if (pos === 'HOME')
        Object.assign(token, { state: LudoTokenState.FINISHED, progress: 56 });
      else
        Object.assign(token, {
          state: pos <= 50 ? LudoTokenState.ACTIVE : LudoTokenState.HOME_PATH,
          progress: pos,
        });
    });
  }
  return LudoMatchRuntime.restore(state, new FixedDiceProvider(o.dice));
}

const game = (rt: LudoMatchRuntime) => rt.getState().game;
const player = (rt: LudoMatchRuntime, id: string) => game(rt).players.find((p) => p.userId === id)!;
const types = (events: LudoRuntimeEvent[]) => events.map((e) => e.type);
const roll = (rt: LudoMatchRuntime) =>
  rt.execute({
    type: 'ROLL_DICE',
    commandId: `r-${game(rt).version}`,
    playerId: game(rt).currentPlayerId!,
    expectedVersion: game(rt).version,
  }).events;
const move = (rt: LudoMatchRuntime, tokenId: string) =>
  rt.execute({
    type: 'MOVE_TOKEN',
    commandId: `m-${game(rt).version}`,
    playerId: game(rt).currentPlayerId!,
    tokenId,
    expectedVersion: game(rt).version,
  }).events;
const extraRolls = (events: LudoRuntimeEvent[]) =>
  events.filter((e) => e.type === T.EXTRA_ROLL_GRANTED);

describe('TRADITIONAL: the match stores its rules', () => {
  it('a new match stores the rule set, one roll per turn, every token in the yard', () => {
    const g = createInitialLudoState('m1', ['p1', 'p2'], 'LUDO_CLASSIC_V3', {
      ruleset: 'TRADITIONAL',
    });
    expect(g.turnRules).toEqual({ ruleset: 'TRADITIONAL' });
    expect(g.yardTries).toBe(1);
    expect(g.players.every((p) => p.tokens.every((t) => t.state === 'BASE'))).toBe(true);
  });

  it('without a rule set (LEGACY) the three yard tries stay', () => {
    const g = createInitialLudoState('m1', ['p1', 'p2'], 'LUDO_CLASSIC_V3');
    expect(g.turnRules).toBeUndefined();
    expect(g.yardTries).toBe(3);
  });

  it('the Ludo definition passes the rule set through and ignores unknown values', () => {
    const t = LUDO_GAME.create('m1', ['p1', 'p2'], 'LUDO_CLASSIC_V3', { ruleset: 'TRADITIONAL' });
    expect(t.game.turnRules).toEqual({ ruleset: 'TRADITIONAL' });
    for (const ruleset of ['D', 'Z', undefined]) {
      const other = LUDO_GAME.create('m1', ['p1', 'p2'], 'LUDO_CLASSIC_V3', { ruleset });
      expect(other.game.turnRules).toBeUndefined();
      expect(other.game.yardTries).toBe(3);
    }
  });

  it('the rules survive a restore (reconnect, recovery)', () => {
    const rt = setup({ dice: [3] });
    const restored = LudoMatchRuntime.restore(rt.getState(), new FixedDiceProvider([3]));
    expect(game(restored).turnRules).toEqual({ ruleset: 'TRADITIONAL' });
    roll(restored);
    expect(game(restored).currentPlayerId).toBe('p2');
  });
});

describe('TRADITIONAL: entering and one roll per turn', () => {
  it.each([1, 2, 3, 4, 5])(
    'a %i never brings a token out, and the turn passes at once',
    (value) => {
      const rt = setup({ dice: [value] });
      const events = roll(rt);
      expect(events.find((e) => e.type === T.DICE_ROLLED)?.diceValue).toBe(value); // the die is kept
      expect(types(events)).toContain(T.NO_LEGAL_MOVE);
      expect(extraRolls(events)).toHaveLength(0);
      expect(game(rt)).toMatchObject({
        currentPlayerId: 'p2',
        turnPhase: LudoTurnPhase.WAITING_FOR_ROLL,
      });
      expect(player(rt, 'p1').tokens.every((t) => t.state === LudoTokenState.BASE)).toBe(true);
    },
  );

  it('even after many turns stuck in the yard, a 1 still does not enter', () => {
    const rt = setup({ dice: [1, 3, 1, 3, 1, 3, 1, 3, 1] });
    for (let i = 0; i < 9; i++) roll(rt);
    expect(player(rt, 'p1').tokens.every((t) => t.state === LudoTokenState.BASE)).toBe(true);
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('a six brings a token out and earns a roll', () => {
    const rt = setup({ dice: [6] });
    roll(rt);
    expect(game(rt).legalTokenIds).toHaveLength(4);
    const events = move(rt, 'RED-1');
    expect(player(rt, 'p1').tokens[0]).toMatchObject({ state: LudoTokenState.ACTIVE, progress: 0 });
    expect(extraRolls(events)[0]?.reasons).toEqual(['SIX']);
    expect(game(rt)).toMatchObject({
      currentPlayerId: 'p1',
      turnPhase: LudoTurnPhase.WAITING_FOR_ROLL,
    });
  });

  it('a blocked start square: the six cannot enter but still earns its roll', () => {
    // Two yellow tokens at progress 26 sit on red's start square (0).
    const rt = setup({ tokens: { p2: [26, 26] }, dice: [6, 2] });
    const first = roll(rt);
    expect(types(first)).toContain(T.NO_LEGAL_MOVE);
    expect(extraRolls(first)[0]?.reasons).toEqual(['SIX']);
    expect(game(rt).currentPlayerId).toBe('p1');
    roll(rt); // 2: nothing can move, no bonus: the turn passes
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('no legal move and no bonus: the turn passes (token on the board, exact finish)', () => {
    const rt = setup({ tokens: { p1: [55, 'HOME', 'HOME', 'HOME'] }, dice: [3] });
    expect(types(roll(rt))).toContain(T.NO_LEGAL_MOVE);
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('finished tokens do not count as on the board: still one roll', () => {
    const rt = setup({ tokens: { p1: ['HOME', 'BASE', 'BASE', 'BASE'] }, dice: [4] });
    roll(rt);
    expect(game(rt).currentPlayerId).toBe('p2');
  });
});

describe('TRADITIONAL: extra rolls', () => {
  it('the first and the second six both earn a roll; the third six ends the turn', () => {
    const rt = setup({ tokens: { p1: [10] }, dice: [6, 6, 6] });
    roll(rt);
    expect(extraRolls(move(rt, 'RED-1'))[0]?.reasons).toEqual(['SIX']);
    roll(rt);
    const second = move(rt, 'RED-1');
    expect(extraRolls(second)[0]?.reasons).toEqual(['SIX']);
    expect(player(rt, 'p1').tokens[0].progress).toBe(22);
    expect(game(rt).currentPlayerId).toBe('p1');
    const third = roll(rt);
    expect(types(third)).toContain(T.THIRD_SIX_FORFEITED);
    expect(types(third)).not.toContain(T.LEGAL_MOVES_READY);
    expect(player(rt, 'p1').tokens[0].progress).toBe(22); // the third six is not played
    expect(game(rt)).toMatchObject({ currentPlayerId: 'p2', consecutiveSixes: 0 });
  });

  it('a six, a six, then a normal roll: the turn ends after the normal move', () => {
    const rt = setup({ tokens: { p1: [10] }, dice: [6, 6, 3] });
    roll(rt);
    move(rt, 'RED-1');
    roll(rt);
    move(rt, 'RED-1');
    roll(rt); // 3: played for you
    expect(player(rt, 'p1').tokens[0].progress).toBe(25);
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('two sixes with no legal move (blocked start) earn two rolls; the third six ends the turn', () => {
    const rt = setup({ tokens: { p2: [26, 26] }, dice: [6, 6, 6] });
    expect(extraRolls(roll(rt))).toHaveLength(1);
    expect(extraRolls(roll(rt))).toHaveLength(1);
    expect(types(roll(rt))).toContain(T.THIRD_SIX_FORFEITED);
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('a capture earns a roll', () => {
    // Yellow at progress 40 is on square 14; red at 10 rolls 4.
    const rt = setup({ tokens: { p1: [10], p2: [40] }, dice: [4, 1] });
    const events = roll(rt); // the only move: played for you
    expect(types(events)).toContain(T.TOKEN_CAPTURED);
    expect(extraRolls(events)[0]?.reasons).toEqual(['CAPTURE']);
    expect(game(rt).currentPlayerId).toBe('p1');
    roll(rt);
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('a token home earns a roll', () => {
    const rt = setup({ tokens: { p1: [52, 10] }, dice: [4, 1] });
    roll(rt);
    const events = move(rt, 'RED-1');
    expect(types(events)).toContain(T.TOKEN_FINISHED);
    expect(extraRolls(events)[0]?.reasons).toEqual(['HOME']);
    expect(game(rt).currentPlayerId).toBe('p1');
  });

  it('six + capture is one roll, not two', () => {
    // Yellow at progress 42 is on square 16.
    const rt = setup({ tokens: { p1: [10], p2: [42] }, dice: [6, 2] });
    roll(rt);
    const events = move(rt, 'RED-1');
    expect(extraRolls(events)).toHaveLength(1);
    expect(extraRolls(events)[0].reasons).toEqual(['SIX', 'CAPTURE']);
    roll(rt);
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('six + token home is one roll', () => {
    const rt = setup({ tokens: { p1: [50] }, dice: [6, 2] });
    roll(rt);
    const events = move(rt, 'RED-1');
    expect(extraRolls(events)).toHaveLength(1);
    expect(extraRolls(events)[0].reasons).toEqual(['SIX', 'HOME']);
    roll(rt); // 2: nothing can move, the turn passes
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('a second six that captures is still one roll', () => {
    // Yellow at progress 48 is on square 22, where red lands with its second six.
    const rt = setup({ tokens: { p1: [10], p2: [48] }, dice: [6, 6, 3] });
    roll(rt);
    move(rt, 'RED-1');
    roll(rt);
    const second = move(rt, 'RED-1');
    expect(extraRolls(second)).toHaveLength(1);
    expect(extraRolls(second)[0].reasons).toEqual(['SIX', 'CAPTURE']);
    roll(rt);
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('capture, then home: each move earns its own roll', () => {
    // Yellow at progress 41 is on square 15.
    const rt = setup({ tokens: { p1: [52, 10], p2: [41] }, dice: [5, 4, 2] });
    expect(extraRolls(roll(rt))[0]?.reasons).toEqual(['CAPTURE']);
    roll(rt);
    expect(extraRolls(move(rt, 'RED-1'))[0]?.reasons).toEqual(['HOME']);
    roll(rt);
    expect(game(rt).currentPlayerId).toBe('p2');
  });

  it('the winning move earns no roll and finishes the match', () => {
    const rt = setup({ goal: 1, tokens: { p1: [50] }, dice: [6] });
    roll(rt);
    const events = move(rt, 'RED-1');
    expect(extraRolls(events)).toHaveLength(0);
    expect(types(events)).toContain(T.MATCH_FINISHED);
    expect(game(rt).phase).toBe(LudoMatchPhase.FINISHED);
    expect(game(rt).winnerOrder[0]).toBe('p1');
  });

  it('3 players: the first home wins the match, with no roll', () => {
    const rt = setup({ players: 3, goal: 1, tokens: { p1: [50] }, dice: [6] });
    roll(rt);
    const events = move(rt, 'RED-1');
    expect(extraRolls(events)).toHaveLength(0);
    expect(game(rt).phase).toBe(LudoMatchPhase.FINISHED);
    expect(game(rt).winnerOrder[0]).toBe('p1');
  });
});

describe('TRADITIONAL: bots and timeouts follow the same rules', () => {
  it('timeout auto-play and bots pick a legal move after a six', () => {
    const rt = setup({ dice: [6] });
    roll(rt);
    const g = game(rt);
    expect(g.legalTokenIds).toContain(chooseTimeoutMove(g, 'p1'));
    const action = decideBotAction(rt.getState(), new Map([['p1', 'EASY' as any]]));
    expect(action).toMatchObject({ type: 'MOVE_TOKEN', playerId: 'p1' });
    expect(g.legalTokenIds).toContain(action!.tokenId);
  });

  it('a bot whose turn it is to roll rolls (no move without a six)', () => {
    const rt = setup({ dice: [1] });
    const action = decideBotAction(rt.getState(), new Map([['p1', 'HARD' as any]]));
    expect(action).toMatchObject({ type: 'ROLL_DICE', playerId: 'p1' });
  });
});

describe.each(VARIANTS)('TRADITIONAL, %s', (rules) => {
  it.each([2, 3, 4])(
    '%i players, goals 1 to 4: a 1 passes, a six enters with a roll',
    (players) => {
      for (const goal of [1, 2, 3, 4]) {
        const passes = setup({ rules, players, goal, dice: [1] });
        roll(passes);
        expect(game(passes).currentPlayerId).not.toBe('p1');

        const enters = setup({ rules, players, goal, dice: [6] });
        roll(enters);
        expect(extraRolls(move(enters, 'RED-1'))[0]?.reasons).toEqual(['SIX']);
        expect(game(enters).currentPlayerId).toBe('p1');
        expect(enters.getState().missedCapturePlayerIds ?? []).toEqual([]);
      }
    },
  );

  it.each([2, 3, 4])(
    '%i players, goals 1 to 4: complete bot matches finish and replay exactly',
    (players) => {
      const ids = ['p1', 'p2', 'p3', 'p4'].slice(0, players);
      for (const goal of [1, 2, 3, 4]) {
        const result = simulateLudoMatch({
          matchId: `t-${rules}-${players}-${goal}`,
          playerIds: ids,
          bots: Object.fromEntries(
            ids.map((id, i) => [
              id,
              i % 2 ? new RandomBot(goal * 10 + i) : new HeuristicBot(goal + i),
            ]),
          ),
          dice: new SeededDiceProvider(`seed-${rules}-${players}-${goal}`),
          rulesVersion: rules,
          tokensToWin: goal,
          ruleset: 'TRADITIONAL',
        });
        expect(result.finalState.phase).toBe(LudoMatchPhase.FINISHED);
        expect(result.finalState.turnRules).toEqual({ ruleset: 'TRADITIONAL' });
        expect(() => replayLudoSimulation(result)).not.toThrow();
      }
    },
  );
});

describe('LEGACY is unchanged', () => {
  it('three yard tries, a 1 never enters', () => {
    const rt = setup({ ruleset: 'LEGACY', dice: [1, 1, 1] });
    roll(rt);
    roll(rt);
    expect(game(rt).currentPlayerId).toBe('p1');
    roll(rt);
    expect(game(rt).currentPlayerId).toBe('p2');
    expect(player(rt, 'p1').tokens.every((t) => t.state === LudoTokenState.BASE)).toBe(true);
  });

  it('chained six bonuses and the third-six penalty', () => {
    const rt = setup({ ruleset: 'LEGACY', tokens: { p1: [10] }, dice: [6, 6, 6] });
    roll(rt);
    move(rt, 'RED-1');
    roll(rt);
    expect(extraRolls(move(rt, 'RED-1'))[0]?.reasons).toEqual(['SIX']);
    expect(types(roll(rt))).toContain(T.THIRD_SIX_FORFEITED);
  });

  it('a state stored before rule sets existed (no turnRules, no yardTries) restores as before', () => {
    const rt = setup({ ruleset: 'LEGACY', dice: [1] });
    const old = rt.getState();
    delete old.game.turnRules;
    delete old.game.yardTries;
    delete old.game.yardMisses;
    const restored = LudoMatchRuntime.restore(old, new FixedDiceProvider([3]));
    roll(restored); // old states had one roll
    expect(game(restored).currentPlayerId).toBe('p2');
  });
});
