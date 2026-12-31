import { LUDO_GAME } from '../../../realtime/ludo/ludo.definition';
import { DiceProvider } from '../dice';
import {
  LUDO_TURN_RULES,
  LudoGameState,
  LudoMatchPhase,
  LudoRulesVersion,
  LudoTokenState,
  SIX_TICKETS_AFTER_ENTRY,
  SIX_TICKETS_BEFORE_ENTRY,
  assertValidLudoState,
} from '../domain';
import { HeuristicBot, RandomBot, replayLudoSimulation, simulateLudoMatch } from '../simulation';
import { LudoMatchRuntime, LudoRuntimeEventType as T } from './index';

/** More sixes (ludo.entry-odds.ts), on the real runtime: red p1, yellow p2. */
const VARIANTS: LudoRulesVersion[] = [
  'LUDO_CLASSIC_V3',
  'LUDO_NO_CAPTURE_V1',
  'LUDO_MISSED_CAPTURE_V1',
];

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

/** A match in play, p1 to roll; [edit] changes the state first. */
function setup(faces: number[], edit: (game: LudoGameState) => void = () => undefined) {
  const starting = new SpyDice([6, 1]);
  const opening = new LudoMatchRuntime('m1', ['p1', 'p2'], starting);
  ['p1', 'p2'].forEach((playerId, expectedVersion) =>
    opening.execute({ type: 'ROLL_FOR_START', commandId: playerId, playerId, expectedVersion }),
  );
  const state = opening.getState();
  edit(state.game);
  const dice = new SpyDice(faces);
  return { rt: LudoMatchRuntime.restore(state, dice), dice, starting };
}
const place = (game: LudoGameState, playerId: string, index: number, progress: number) =>
  Object.assign(game.players.find((p) => p.userId === playerId)!.tokens[index], {
    progress,
    state: progress <= 50 ? LudoTokenState.ACTIVE : LudoTokenState.HOME_PATH,
  });
const game = (rt: LudoMatchRuntime) => rt.getState().game;
const act = (rt: LudoMatchRuntime, tokenId?: string) => {
  const { version, currentPlayerId } = game(rt);
  const base = {
    commandId: `c-${version}`,
    playerId: currentPlayerId!,
    expectedVersion: version,
  };
  return rt.execute(
    tokenId ? { ...base, type: 'MOVE_TOKEN', tokenId } : { ...base, type: 'ROLL_DICE' },
  ).events;
};

describe('six help', () => {
  it('publishes 39% to 50% before and 1/6 to 35% after the first token out', () => {
    const percent = (row: readonly number[]) => row.map((t) => Math.round(t / 6));
    expect(percent(SIX_TICKETS_BEFORE_ENTRY)).toEqual([39, 41, 43, 45, 47, 50]);
    expect(percent(SIX_TICKETS_AFTER_ENTRY)).toEqual([17, 20, 25, 30, 35, 35]);
  });

  it('a new match has it from the start, is labelled for audit, and starting rolls are fair', () => {
    const { game: g } = LUDO_GAME.create('m1', ['p1', 'p2'], 'LUDO_CLASSIC_V3', {});
    expect(g.sixHelp).toEqual({ misses: { p1: 0, p2: 0 }, out: [], bonus: false });
    expect(g.entryMisses).toBeUndefined();
    expect(LUDO_TURN_RULES).toBe('TRADITIONAL_SIX_HELP');
    expect(setup([]).starting.asked).toEqual(['fair', 'fair']);
  });

  it('rises per player with their own misses, capped at 50% with no token out', () => {
    const { rt, dice } = setup(Array<number>(14).fill(2));
    for (let i = 0; i < 14; i += 1) act(rt);
    expect(dice.asked).toEqual([234, 246, 258, 270, 282, 300, 300].flatMap((t) => [t, t]));
  });

  it('keeps going after the first token is out, capped at 35%', () => {
    const { rt, dice } = setup(Array<number>(14).fill(1), (g) => {
      place(g, 'p1', 0, 1);
      place(g, 'p2', 0, 1);
      g.sixHelp!.out = ['p1', 'p2'];
    });
    // One token each: every move plays by itself.
    for (let i = 0; i < 14; i += 1) act(rt);
    expect(dice.asked).toEqual([100, 120, 150, 180, 210, 210, 210].flatMap((t) => [t, t]));
  });

  it('a six that gets a token out starts at 1/6; its bonus roll is fair and does not count', () => {
    const { rt, dice } = setup([2, 2, 6, 3, 2, 2], undefined);
    act(rt); // p1 misses
    act(rt); // p2 misses
    act(rt); // p1: six at 41%
    expect(game(rt).sixHelp!.misses.p1).toBe(0);
    act(rt, 'RED-1');
    expect(game(rt).sixHelp).toMatchObject({ out: ['p1'], bonus: true });
    expect(act(rt)[0]).not.toHaveProperty('sixTickets'); // the extra roll: 3
    expect(game(rt).sixHelp).toMatchObject({ misses: { p1: 0 }, bonus: false });
    act(rt); // p2
    act(rt); // p1 opens a turn again
    expect(dice.asked).toEqual([234, 234, 246, 'fair', 246, 100]);
  });

  it('the extra roll after a capture is fair too, and a miss there does not count', () => {
    const { rt, dice } = setup([4, 2], (g) => {
      place(g, 'p1', 0, 11); // square 11, +4 = 15
      place(g, 'p2', 0, 41); // 26 + 41 = square 15
      g.sixHelp!.misses.p1 = 3;
      g.sixHelp!.out = ['p1', 'p2'];
    });
    expect(act(rt).map((e) => e.type)).toContain(T.TOKEN_CAPTURED);
    act(rt);
    expect(dice.asked).toEqual([180, 'fair']);
    expect(game(rt).sixHelp).toEqual({
      misses: { p1: 4, p2: 0 },
      out: ['p1', 'p2'],
      bonus: false,
    });
  });

  it('a player sent all the way back keeps the 35% cap: out is for good', () => {
    const { rt, dice } = setup([2], (g) => {
      g.sixHelp = { misses: { p1: 5, p2: 0 }, out: ['p1'], bonus: false };
    });
    act(rt);
    expect(dice.asked).toEqual([210]);
  });

  it('leaving with an extra roll due does not make the next player roll fair', () => {
    const { rt, dice } = setup([6, 2]);
    act(rt);
    act(rt, 'RED-1');
    const third = LudoMatchRuntime.restore(rt.getState(), dice);
    act(third); // 2: the turn passes
    expect(game(third).sixHelp!.bonus).toBe(false);
    expect(game(third).currentPlayerId).toBe('p2');
  });

  it('refuses a broken counter', () => {
    const base = game(setup([]).rt);
    for (const misses of [-1, 6, 1.5])
      expect(() =>
        assertValidLudoState({
          ...base,
          sixHelp: { misses: { p1: misses, p2: 0 }, out: [], bonus: false },
        }),
      ).toThrow('Invalid six misses.');
  });

  it.each(VARIANTS.flatMap((rules) => [2, 3, 4].map((players) => [rules, players] as const)))(
    '%s, %i players, goals 1 to 4: full matches finish and replay exactly',
    (rules, players) => {
      const ids = ['p1', 'p2', 'p3', 'p4'].slice(0, players);
      for (const goal of [1, 2, 3, 4]) {
        const result = simulateLudoMatch({
          matchId: `sh-${rules}-${players}-${goal}`,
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
