import { GameEntryService } from '../../game-entry/game-entry.service';
import { MatchStatus } from '../../generated/prisma/enums';
import { createTestRedis } from '../../test-utils/redis-test.util';
import { StaleRuntimeStateError } from '../../match-history/match-history.service';
import { commandFingerprint } from '../turn-game/command-fingerprint';
import { LudoRuntimeRepository, LudoRuntimeService } from './ludo-runtime.service';

const MATCH = 'match-1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** [ruleset]: what the match row stored at creation (null/undefined = older match). */
async function createHarness(ruleset?: string | null, row: Record<string, unknown> = {}) {
  const { redis, cleanup } = await createTestRedis();
  const match = {
    id: MATCH,
    status: MatchStatus.READY as MatchStatus,
    entrySecuredAt: new Date(),
    rulesVersion: 'LUDO_CLASSIC_V3',
    tokensToWin: 4,
    ruleset: ruleset ?? null,
    source: 'CHALLENGE',
    stakeAmountMinor: 1000n,
    ...row,
    game: { code: 'LUDO' },
    participants: [
      { userId: 'A', seat: 0 },
      { userId: 'B', seat: 1 },
    ],
  };
  let dbDelayMs = 0;
  const prisma = {
    match: {
      findUnique: jest.fn(async () => {
        if (dbDelayMs) await sleep(dbDelayMs);
        return { ...match };
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    matchParticipant: {
      findUnique: jest.fn(async ({ where }: any) =>
        match.participants.some((p) => p.userId === where.matchId_userId.userId)
          ? { id: 'p' }
          : null,
      ),
    },
  };
  const history = {
    persistExecution: jest.fn(async (_input: any): Promise<boolean> => true),
    saveInitialCheckpoint: jest.fn(async (_matchId: string, state: unknown) => state),
    getCheckpoint: jest.fn(async () => null),
    getCheckpointVersion: jest.fn(async (): Promise<number | null> => null),
    getCommandAdmission: jest.fn(async () => ({
      checkpointMatches: true,
      command: null as { fingerprint: string; resultingVersion: number } | null,
    })),
  };
  const settlement = {
    settleMatchResult: jest.fn(async () => undefined),
    settleDraw: jest.fn(async () => undefined),
  };
  const config = { get: (key: string) => (key.startsWith('REDIS_') ? 3600 : undefined) };
  const repository = new LudoRuntimeRepository(redis, config as any);
  const service = new LudoRuntimeService(
    prisma as any,
    redis,
    repository,
    new GameEntryService(prisma as any, {} as any),
    settlement as any,
    history as any,
  );
  return {
    service,
    redis,
    repository,
    match,
    history,
    settlement,
    prisma,
    cleanup,
    slowDb: (ms: number) => (dbDelayMs = ms),
    /** Database reads so far (match + participant lookups). */
    calls: () =>
      prisma.match.findUnique.mock.calls.length +
      prisma.matchParticipant.findUnique.mock.calls.length,
  };
}

/**
 * A second service (a fresh process: nothing verified yet) on the same Redis,
 * whose PostgreSQL checkpoint is [durable].
 */
async function createHarnessOn(
  h: Awaited<ReturnType<typeof createHarness>>,
  durable: unknown,
): Promise<LudoRuntimeService> {
  const history = {
    ...h.history,
    getCheckpoint: jest.fn(async () => durable),
    getCheckpointVersion: async (...args: any[]) =>
      (await (h.history.getCheckpointVersion as any)(...args)) ??
      (durable as any)?.game?.version ??
      null,
  };
  return new LudoRuntimeService(
    h.prisma as any,
    h.redis,
    h.repository,
    new GameEntryService(h.prisma as any, {} as any),
    h.settlement as any,
    history as any,
  );
}

describe('LudoRuntimeService on the shared turn-game runtime (real Redis)', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  const rollForStart = (
    playerId: string,
    expectedVersion: number,
    commandId = `${playerId}-${expectedVersion}`,
  ) =>
    h.service.execute({
      matchId: MATCH,
      type: 'ROLL_FOR_START',
      playerId,
      commandId,
      expectedVersion,
    });

  it('concurrent first joins share one snapshot, created with the match options', async () => {
    const [a, b] = await Promise.all([
      h.service.getSnapshot(MATCH, 'A'),
      h.service.getSnapshot(MATCH, 'B'),
    ]);
    expect(a).toEqual(b);
    expect(a.game.rulesVersion).toBe('LUDO_CLASSIC_V3');
    expect(a.game.tokensToWin).toBe(4);
    expect(a.startingRoll.candidatePlayerIds).toEqual(['A', 'B']);
    expect(h.history.saveInitialCheckpoint).toHaveBeenCalledTimes(1);
  });

  it('rejects commands on a cancelled match even while a snapshot is still in Redis', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    h.match.status = MatchStatus.CANCELLED;
    await expect(rollForStart('A', state.game.version)).rejects.toMatchObject({
      response: { code: 'MATCH_NOT_ACTIVE' },
    });
  });

  it('a history failure is never acknowledged; the committed result is finished later, once', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    h.history.persistExecution.mockRejectedValueOnce(new Error('db down'));
    const listener = jest.fn();
    h.service.onExecuted(listener);

    await expect(rollForStart('A', state.game.version, 'roll-1')).rejects.toMatchObject({
      response: { code: 'MATCH_SAVE_PENDING' },
    });
    expect(listener).not.toHaveBeenCalled(); // not published, no bots, no settlement
    expect(await h.repository.getPending(MATCH)).toHaveLength(1);
    expect(await h.redis.raw().sMembers(h.repository.postCommitRetryKey())).toEqual([MATCH]);

    // The client retries the same command: the original result, now durable.
    const retried = await rollForStart('A', state.game.version, 'roll-1');
    expect(retried).toMatchObject({ duplicate: true, version: 1 });
    expect(h.history.persistExecution).toHaveBeenCalledTimes(2);
    expect(h.history.persistExecution.mock.calls[1][0]).toMatchObject({
      commandId: 'roll-1',
      previousVersion: 0,
      state: { game: { version: 1 } },
    });
    expect(await h.repository.getPending(MATCH)).toEqual([]);

    await h.service.retryPostCommit();
    expect(h.history.saveInitialCheckpoint).toHaveBeenCalledTimes(1);
    expect(await h.redis.raw().sMembers(h.repository.postCommitRetryKey())).toEqual([]);
  });

  it('a snapshot read finishes a pending result before showing it, or refuses while the database is down', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    h.history.persistExecution.mockRejectedValueOnce(new Error('db down'));
    await expect(rollForStart('A', state.game.version)).rejects.toThrow();
    h.history.persistExecution.mockRejectedValueOnce(new Error('still down'));
    await expect(h.service.getSnapshot(MATCH, 'B')).rejects.toMatchObject({
      response: { code: 'MATCH_SAVE_PENDING' },
    });
    const shown = await h.service.getSnapshot(MATCH, 'B');
    expect(shown.game.version).toBe(1);
    expect(await h.repository.getPending(MATCH)).toEqual([]);
  });

  it('a crash between the Redis commit and PostgreSQL is finished by the next command', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    // Simulate the crash: commit in Redis exactly as execute does, then stop.
    const lock = { key: h.repository.lockKey(MATCH), token: 't' };
    await h.redis.raw().set(lock.key, lock.token);
    const next = JSON.parse(JSON.stringify(state));
    next.game.version = 1;
    next.startingRoll.rolls.A = 4;
    await h.repository.commitCommand({
      matchId: MATCH,
      commandId: 'lost',
      fingerprint: 'f',
      state: next,
      previousVersion: 0,
      resultingVersion: 1,
      events: [{ type: 'STARTING_ROLL', version: 1 }],
      lock,
    });
    await h.redis.raw().del(lock.key);

    const recovered = jest.fn();
    h.service.onRecovered(recovered);
    await rollForStart('B', 1);
    const calls = h.history.persistExecution.mock.calls.map((c: any[]) => c[0].commandId);
    expect(calls).toEqual(['lost', 'B-1']); // the orphan first, in order
    // It was never published: it is now, before B's own result.
    expect(recovered.mock.calls.map((c: any[]) => c[1][0].commandId)).toEqual(['lost']);
  });

  it('a stale Redis snapshot (older than the PostgreSQL checkpoint) is replaced, not played on', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const a = await rollForStart('A', state.game.version);
    const durable = a.state; // version 1, saved to PostgreSQL
    // Redis comes back from an older save: version 0, and a fresh process.
    await h.redis.raw().set(h.repository.snapshotKey(MATCH), JSON.stringify(state));
    const fresh = await createHarnessOn(h, durable);
    const shown = await fresh.getSnapshot(MATCH, 'A');
    expect(shown.game.version).toBe(1);
    expect(shown.startingRoll).toEqual(durable.startingRoll);
    // A command from the stale view is refused; the current one works.
    await expect(
      fresh.execute({
        matchId: MATCH,
        type: 'ROLL_FOR_START',
        playerId: 'B',
        commandId: 'x',
        expectedVersion: 0,
      }),
    ).rejects.toThrow('MATCH_VERSION_CONFLICT');
    const b = await fresh.execute({
      matchId: MATCH,
      type: 'ROLL_FOR_START',
      playerId: 'B',
      commandId: 'y',
      expectedVersion: 1,
    });
    expect(b.version).toBe(2);
  });

  it('a retry whose Redis record was lost (Redis restart) returns the original, not a second roll', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const a = await rollForStart('A', state.game.version, 'roll-a');
    await h.redis.raw().del(h.repository.commandKey(MATCH, 'roll-a'));
    h.history.getCommandAdmission.mockResolvedValueOnce({
      checkpointMatches: true,
      command: {
        fingerprint: commandFingerprint({
          matchId: MATCH,
          commandId: 'roll-a',
          type: 'ROLL_FOR_START',
          expectedVersion: state.game.version,
          playerId: 'A',
        }),
        resultingVersion: a.version,
      },
    });
    const again = await rollForStart('A', state.game.version, 'roll-a');
    expect(again).toMatchObject({ duplicate: true, version: a.version, events: [] });
    expect(again.state.startingRoll).toEqual(a.state.startingRoll);
  });

  it('a commit whose lock expired (someone else holds it now) writes nothing', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const lockKey = h.repository.lockKey(MATCH);
    // While A's command computes, its lock expires and another holder takes it.
    h.history.getCheckpointVersion.mockImplementationOnce(async () => {
      await h.redis.raw().set(lockKey, 'someone-else');
      return null;
    });
    const fresh = await createHarnessOn(h, null);
    await expect(
      fresh.execute({
        matchId: MATCH,
        type: 'ROLL_FOR_START',
        playerId: 'A',
        commandId: 'late',
        expectedVersion: 0,
      }),
    ).rejects.toThrow();
    const stored = (await h.service.getStoredSnapshot(MATCH))!;
    expect(stored.game.version).toBe(state.game.version);
    expect(await h.repository.getCommand(MATCH, 'late')).toBeNull();
    expect(await h.repository.getPending(MATCH)).toEqual([]);
  });

  it('a stale branch refused by PostgreSQL is discarded: durable state back, nothing published', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const durable = JSON.parse(JSON.stringify(state));
    durable.game.version = 7; // PostgreSQL moved on (another process) before Redis rolled back
    h.history.getCheckpoint.mockImplementation(async () => durable);
    h.history.persistExecution.mockRejectedValueOnce(new StaleRuntimeStateError(MATCH));
    const listener = jest.fn();
    h.service.onExecuted(listener);
    await expect(rollForStart('A', state.game.version, 'branch')).rejects.toThrow(
      'MATCH_VERSION_CONFLICT',
    );
    expect(listener).not.toHaveBeenCalled();
    expect((await h.service.getStoredSnapshot(MATCH))!.game.version).toBe(7);
    expect(await h.repository.getCommand(MATCH, 'branch')).toBeNull();
    expect(await h.repository.getPending(MATCH)).toEqual([]);
  });

  it('a result finished late is published exactly once, even with two finishers at once', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    h.history.persistExecution.mockRejectedValueOnce(new Error('db down'));
    await expect(rollForStart('A', state.game.version, 'late')).rejects.toThrow();
    const recovered = jest.fn();
    const bots = jest.fn();
    h.service.onRecovered(recovered);
    h.service.onExecuted(bots);
    await Promise.all([h.service.getSnapshot(MATCH, 'A'), h.service.getSnapshot(MATCH, 'B')]);
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(recovered.mock.calls[0][1].map((e: any) => e.commandId)).toEqual(['late']);
    expect(recovered.mock.calls[0][1][0].events.length).toBeGreaterThan(0);
    expect(bots).toHaveBeenCalledTimes(1); // bots see the state they missed
  });

  it('a match that ends while PostgreSQL is down is settled exactly once after it recovers', async () => {
    await h.service.getSnapshot(MATCH, 'A');
    h.history.persistExecution.mockRejectedValueOnce(new Error('db down'));
    await expect(
      h.service.execute({
        matchId: MATCH,
        type: 'RESIGN',
        playerId: 'B',
        commandId: 'resign',
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({ response: { code: 'MATCH_SAVE_PENDING' } });
    await h.service.flushPersistence(MATCH);
    expect(h.settlement.settleMatchResult).not.toHaveBeenCalled();

    await h.service.retryPostCommit();
    await h.service.retryPostCommit();
    expect(h.settlement.settleMatchResult).toHaveBeenCalledTimes(1);
    expect(h.settlement.settleMatchResult).toHaveBeenCalledWith(MATCH, ['A', 'B']);
    expect(await h.redis.raw().sMembers(h.repository.postCommitRetryKey())).toEqual([]);
  });

  it('Redis restarted empty: a started match continues from its PostgreSQL checkpoint', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const a = await rollForStart('A', state.game.version);
    h.history.getCheckpoint.mockImplementation(async () => JSON.parse(JSON.stringify(a.state)));
    await h.redis.raw().del([h.repository.snapshotKey(MATCH), h.repository.pendingKey(MATCH)]);
    const fresh = await createHarnessOn(h, a.state);
    // Still READY in the database (starting rolls): never restarted from scratch.
    const shown = await fresh.getSnapshot(MATCH, 'B');
    expect(shown.game.version).toBe(1);
    expect(shown.startingRoll).toEqual(a.state.startingRoll);
  });

  it('a manual roll racing the timeout auto-roll: exactly one plays', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const results = await Promise.allSettled([
      rollForStart('A', state.game.version, 'player-roll'),
      h.service.execute(
        {
          matchId: MATCH,
          type: 'ROLL_FOR_START',
          playerId: 'A',
          commandId: `timeout:start:${MATCH}:A:0`,
          expectedVersion: state.game.version,
        },
        { lockWaitMs: 0 },
      ),
    ]);
    const played = results.filter((r) => r.status === 'fulfilled' && !(r as any).value.duplicate);
    expect(played).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(['MATCH_VERSION_CONFLICT', 'RESOURCE_BUSY']).toContain(
          (r.reason as any).response?.code ?? (r.reason as Error).message,
        );
      }
    }
    expect(h.history.persistExecution).toHaveBeenCalledTimes(1);
  });

  it('a commit on top of a version that changed meanwhile writes nothing', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const lock = { key: h.repository.lockKey(MATCH), token: 'mine' };
    await h.redis.raw().set(lock.key, lock.token);
    const moved = JSON.parse(JSON.stringify(state));
    moved.game.version = 5;
    await h.redis.raw().set(h.repository.snapshotKey(MATCH), JSON.stringify(moved));
    await expect(
      h.repository.commitCommand({
        matchId: MATCH,
        commandId: 'old',
        fingerprint: 'f',
        state: { ...state, game: { ...state.game, version: 1 } },
        previousVersion: 0,
        resultingVersion: 1,
        events: [],
        lock,
      }),
    ).rejects.toThrow('RUNTIME_COMMIT_VERSION_CONFLICT');
    expect((await h.service.getStoredSnapshot(MATCH))!.game.version).toBe(5);
    expect(await h.repository.getCommand(MATCH, 'old')).toBeNull();
  });

  it('concurrent commands wait for the lock and resolve by version, not RESOURCE_BUSY', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    h.slowDb(40);
    const results = await Promise.allSettled([
      rollForStart('A', state.game.version),
      rollForStart('B', state.game.version),
    ]);

    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as Error).message).toBe('MATCH_VERSION_CONFLICT');
  });

  it('ten concurrent copies of one command run it once; every copy gets the same result', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => rollForStart('A', state.game.version, 'burst')),
    );
    const ok = results.filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled');
    expect(ok.filter((r) => !r.value.duplicate)).toHaveLength(1);
    expect(new Set(ok.map((r) => r.value.version))).toEqual(new Set([1]));
    // Any copy that could not get the lock in time was refused, never re-run.
    for (const r of results)
      if (r.status === 'rejected') expect(r.reason.response?.code).toBe('RESOURCE_BUSY');
    expect(h.history.persistExecution).toHaveBeenCalledTimes(1);
  });

  it('duplicate commandId is idempotent', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const first = await rollForStart('A', state.game.version, 'same');
    const second = await rollForStart('A', state.game.version, 'same');
    expect(second.duplicate).toBe(true);
    expect(second.version).toBe(first.version);
    expect(h.history.persistExecution).toHaveBeenCalledTimes(1);
  });

  it('acknowledges only after PostgreSQL has the result', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    let releaseDb!: () => void;
    h.history.persistExecution.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (releaseDb = () => resolve(true))),
    );
    let done = false;
    const pending = rollForStart('A', state.game.version).then((r) => {
      done = true;
      return r;
    });
    await sleep(30);
    expect(done).toBe(false); // still waiting for the database
    releaseDb();
    const result = await pending;
    expect(result.events.length).toBeGreaterThan(0);
    expect(h.history.persistExecution).toHaveBeenCalledTimes(1);
    expect(await h.repository.getPending(MATCH)).toEqual([]);
  });

  it('persists rapid commands strictly in order', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const order: number[] = [];
    h.history.persistExecution.mockImplementation(async (input: any) => {
      await sleep(input.state.game.version === 1 ? 30 : 0); // first write is slower
      order.push(input.state.game.version);
      return true;
    });
    const first = await rollForStart('A', state.game.version);
    await rollForStart('B', first.version);
    await h.service.flushPersistence(MATCH);
    expect(order).toEqual([1, 2]);
  });

  it('stays cancellable through the whole starting roll, then stops checking the database', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const before = h.calls();
    const a = await rollForStart('A', state.game.version);
    expect(h.calls()).toBe(before + 1); // pre-game: the match may still be refunded
    await rollForStart('B', a.version);
    await h.service.flushPersistence(MATCH);
    const playing = (await h.service.getStoredSnapshot(MATCH))!;
    if (playing.game.phase !== 'PLAYING') return; // starting-roll tie; covered elsewhere
    expect(h.prisma.match.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: MatchStatus.PLAYING }) }),
    );
    const hot = h.calls();
    await h.service.execute({
      matchId: MATCH,
      type: 'ROLL_DICE',
      playerId: playing.game.currentPlayerId!,
      commandId: 'hot',
      expectedVersion: playing.game.version,
    });
    expect(h.calls()).toBe(hot);
  });

  it('a resignation finishes the match and settles it for the opponent', async () => {
    const state = await h.service.getSnapshot(MATCH, 'A');
    const a = await rollForStart('A', state.game.version);
    const b = await rollForStart('B', a.version);
    const playing = b.state;
    if (playing.game.phase !== 'PLAYING') return; // tie
    const loser = playing.game.currentPlayerId!;
    const winner = loser === 'A' ? 'B' : 'A';
    await h.service.execute({
      matchId: MATCH,
      type: 'RESIGN',
      playerId: loser,
      commandId: 'resign',
      expectedVersion: playing.game.version,
    });
    await h.service.flushPersistence(MATCH);
    expect(h.settlement.settleMatchResult).toHaveBeenCalledWith(MATCH, [winner, loser]);
    expect(h.prisma.match.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: MatchStatus.FINISHING, isDraw: false }),
      }),
    );
  });
});

describe('LudoRuntimeService: the rule set of new matches (real Redis)', () => {
  it('a match stored as TRADITIONAL at creation plays TRADITIONAL', async () => {
    const h = await createHarness('TRADITIONAL');
    try {
      const state = await h.service.getSnapshot(MATCH, 'A');
      expect(state.game.turnRules).toEqual({ ruleset: 'TRADITIONAL' });
      expect(state.game.yardTries).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('a match stored as LEGACY keeps the current rules', async () => {
    const h = await createHarness();
    try {
      const state = await h.service.getSnapshot(MATCH, 'A');
      expect(state.game.turnRules).toBeUndefined();
      expect(state.game.yardTries).toBe(3);
    } finally {
      await h.cleanup();
    }
  });

  it('an older match (no stored rule set) is LEGACY; unknown stored values too', async () => {
    for (const stored of [null, 'D', 'Z']) {
      const h = await createHarness(stored);
      try {
        const state = await h.service.getSnapshot(MATCH, 'A');
        expect(state.game.turnRules).toBeUndefined();
        expect(state.game.yardTries).toBe(3);
      } finally {
        await h.cleanup();
      }
    }
  });

  it('FIRST_ENTRY_V1 starts only as free practice: any stake or other source is refused', async () => {
    for (const row of [
      { source: 'PRACTICE', stakeAmountMinor: 1n },
      { source: 'CHALLENGE', stakeAmountMinor: 0n },
      { source: null, stakeAmountMinor: 0n },
      {},
    ]) {
      const h = await createHarness('FIRST_ENTRY_V1', row);
      try {
        await expect(h.service.getSnapshot(MATCH, 'A')).rejects.toMatchObject({
          response: { code: 'LUDO_RULESET_NOT_ALLOWED' },
        });
        expect(h.history.saveInitialCheckpoint).not.toHaveBeenCalled();
      } finally {
        await h.cleanup();
      }
    }
    const h = await createHarness('FIRST_ENTRY_V1', { source: 'PRACTICE', stakeAmountMinor: 0n });
    try {
      const state = await h.service.getSnapshot(MATCH, 'A');
      expect(state.game.turnRules).toEqual({ ruleset: 'FIRST_ENTRY_V1' });
      expect(state.game.entryMisses).toEqual({ A: 0, B: 0 });
    } finally {
      await h.cleanup();
    }
  });

  it('a duplicate command (retry, reconnect) does not roll or count again', async () => {
    const h = await createHarness('TRADITIONAL');
    try {
      let state = await h.service.getSnapshot(MATCH, 'A');
      // Finish the starting roll (any ties re-roll).
      for (let i = 0; state.game.phase === 'PRE_GAME' && i < 40; i++) {
        const pending = state.startingRoll.candidatePlayerIds.find(
          (id) => state.startingRoll.rolls[id] === undefined,
        )!;
        state = (
          await h.service.execute({
            type: 'ROLL_FOR_START',
            matchId: MATCH,
            commandId: `start-${i}`,
            playerId: pending,
            expectedVersion: state.game.version,
          } as any)
        ).state;
      }
      const command = {
        type: 'ROLL_DICE',
        matchId: MATCH,
        commandId: 'roll-once',
        playerId: state.game.currentPlayerId!,
        expectedVersion: state.game.version,
      } as any;
      const first = await h.service.execute(command);
      const again = await h.service.execute(command);
      expect(again.duplicate).toBe(true);
      expect(again.events).toEqual([]);
      expect(again.state.game).toEqual(first.state.game); // same die and counters
    } finally {
      await h.cleanup();
    }
  });
});
