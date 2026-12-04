import { FixedDiceProvider } from '../dice';
import { LudoTokenState, LudoTurnPhase } from '../domain';
import { LudoMatchRuntime, LudoRuntimeEventType } from './index';

/** p1 starts (5 against 2), then rolls [rolls]. */
function started(rolls: number[]) {
  const dice = new FixedDiceProvider([5, 2, ...rolls]);
  const runtime = new LudoMatchRuntime('m1', ['p1', 'p2'], dice, undefined, 'LUDO_CLASSIC_V3');
  for (const playerId of ['p1', 'p2']) {
    runtime.execute({
      type: 'ROLL_FOR_START',
      commandId: `start-${playerId}`,
      playerId,
      expectedVersion: runtime.getState().game.version,
    });
  }
  return { runtime, dice };
}

const roll = (runtime: LudoMatchRuntime, playerId = 'p1') =>
  runtime.execute({
    type: 'ROLL_DICE',
    commandId: `roll-${runtime.getState().game.version}`,
    playerId,
    expectedVersion: runtime.getState().game.version,
  });

describe('Ludo: three tries while every token is in the yard', () => {
  it('a new match gets three tries; misses keep the turn, the third passes it', () => {
    const { runtime } = started([3, 4, 1]);
    expect(runtime.getState().game.yardTries).toBe(3);

    const first = roll(runtime);
    expect(first.events.map((e) => e.type)).toEqual([
      LudoRuntimeEventType.DICE_ROLLED,
      LudoRuntimeEventType.EXTRA_ROLL_GRANTED,
    ]);
    expect(first.events[1]).toMatchObject({ reason: 'YARD_TRY', tryNumber: 2, tries: 3 });
    expect(runtime.getState().game).toMatchObject({
      currentPlayerId: 'p1',
      turnPhase: LudoTurnPhase.WAITING_FOR_ROLL,
    });

    expect(roll(runtime).events[1]).toMatchObject({ reason: 'YARD_TRY', tryNumber: 3 });

    const third = roll(runtime);
    expect(third.events.map((e) => e.type)).toContain(LudoRuntimeEventType.NO_LEGAL_MOVE);
    expect(runtime.getState().game).toMatchObject({ currentPlayerId: 'p2', yardMisses: 0 });
  });

  it('a six on a later try brings a token out as usual', () => {
    const { runtime } = started([2, 6]);
    roll(runtime);
    roll(runtime);
    const game = runtime.getState().game;
    expect(game.turnPhase).toBe(LudoTurnPhase.WAITING_FOR_MOVE);
    expect(game.legalTokenIds.length).toBeGreaterThan(0);
    expect(game.yardMisses).toBe(0);
  });

  it('with a token on the board a miss passes the turn (one roll, as always)', () => {
    const { runtime, dice } = started([]);
    const state = runtime.getState();
    // p1 has a token in its home column that needs exactly 1 to finish.
    const token = state.game.players.find((p) => p.userId === 'p1')!.tokens[0];
    token.state = LudoTokenState.HOME_PATH;
    token.progress = 55;
    const restored = LudoMatchRuntime.restore(state, new FixedDiceProvider([3]));
    expect(dice.remaining()).toBe(0);
    roll(restored);
    expect(restored.getState().game.currentPlayerId).toBe('p2');
  });

  it('a match created before the rule keeps one roll in the yard', () => {
    const { runtime } = started([]);
    const state = runtime.getState();
    delete state.game.yardTries;
    delete state.game.yardMisses;
    const old = LudoMatchRuntime.restore(state, new FixedDiceProvider([3]));
    roll(old);
    expect(old.getState().game.currentPlayerId).toBe('p2');
  });
});
