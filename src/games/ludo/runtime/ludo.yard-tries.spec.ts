import { FixedDiceProvider } from '../dice';
import { LudoTurnPhase } from '../domain';
import { LudoMatchRuntime, LudoRuntimeEventType } from './index';

/**
 * DRAIN ONLY: matches created before the one-roll cleanup (December 2026)
 * stored `yardTries: 3`. A live one must end under the rules it started with;
 * nothing new can get them. Delete this file with the yard-try branch.
 */
function started(rolls: number[], yardTries?: number) {
  const runtime = new LudoMatchRuntime(
    'm1',
    ['p1', 'p2'],
    new FixedDiceProvider([5, 2]),
    undefined,
    'LUDO_CLASSIC_V3',
  );
  for (const playerId of ['p1', 'p2']) {
    runtime.execute({
      type: 'ROLL_FOR_START',
      commandId: `start-${playerId}`,
      playerId,
      expectedVersion: runtime.getState().game.version,
    });
  }
  // What Redis or the checkpoint hold for an old match, as JSON.
  const stored = JSON.parse(JSON.stringify(runtime.getState()));
  if (yardTries !== undefined) Object.assign(stored.game, { yardTries, yardMisses: 0 });
  return LudoMatchRuntime.restore(stored, new FixedDiceProvider(rolls));
}

const roll = (runtime: LudoMatchRuntime) =>
  runtime.execute({
    type: 'ROLL_DICE',
    commandId: `roll-${runtime.getState().game.version}`,
    playerId: runtime.getState().game.currentPlayerId!,
    expectedVersion: runtime.getState().game.version,
  });

describe('Ludo: matches from before the one-roll cleanup (drain)', () => {
  it('a new match has no yard tries: a miss passes the turn', () => {
    const runtime = started([3]);
    expect(runtime.getState().game.yardTries).toBeUndefined();
    roll(runtime);
    expect(runtime.getState().game.currentPlayerId).toBe('p2');
  });

  it('a stored match with three tries keeps them until it ends', () => {
    const runtime = started([3, 4, 1], 3);
    const first = roll(runtime);
    expect(first.events[1]).toMatchObject({
      type: LudoRuntimeEventType.EXTRA_ROLL_GRANTED,
      reason: 'YARD_TRY',
      tryNumber: 2,
      tries: 3,
    });
    expect(runtime.getState().game).toMatchObject({
      currentPlayerId: 'p1',
      turnPhase: LudoTurnPhase.WAITING_FOR_ROLL,
    });
    roll(runtime);
    roll(runtime);
    expect(runtime.getState().game).toMatchObject({ currentPlayerId: 'p2', yardMisses: 0 });
  });

  it('a stored match that already had one roll (yardTries: 1) stays at one', () => {
    const runtime = started([3], 1);
    roll(runtime);
    expect(runtime.getState().game.currentPlayerId).toBe('p2');
  });
});
