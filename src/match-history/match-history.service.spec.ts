import { MatchSource, MatchStatus } from '../generated/prisma/enums';
import { MatchHistoryService } from './match-history.service';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('MatchHistoryService.pruneEvents', () => {
  function harness(batches: string[][]) {
    const findMany = jest.fn(async (_args: any) => (batches.shift() ?? []).map((id) => ({ id })));
    const deleteMany = jest.fn(async ({ where }: any) => ({ count: where.matchId.in.length * 5 }));
    const service = new MatchHistoryService({
      match: { findMany },
      matchEvent: { deleteMany },
    } as any);
    return { service, findMany, deleteMany };
  }

  it('deletes events only for closed matches: older than 30 days, or 1 day for practice', async () => {
    const now = Date.UTC(2026, 10, 17);
    const { service, findMany, deleteMany } = harness([['old-1', 'old-2'], ['practice-1']]);

    expect(await service.pruneEvents(now)).toBe(15);

    const closed = { in: [MatchStatus.FINISHED, MatchStatus.CANCELLED, MatchStatus.ABORTED] };
    expect(findMany.mock.calls[0][0].where).toEqual({
      updatedAt: { lt: new Date(now - 30 * DAY_MS) },
      status: closed,
      events: { some: {} },
    });
    expect(findMany.mock.calls[1][0].where).toEqual({
      source: MatchSource.PRACTICE,
      updatedAt: { lt: new Date(now - DAY_MS) },
      status: closed,
      events: { some: {} },
    });
    expect(deleteMany).toHaveBeenCalledWith({ where: { matchId: { in: ['old-1', 'old-2'] } } });
    expect(deleteMany).toHaveBeenCalledWith({ where: { matchId: { in: ['practice-1'] } } });
  });

  it('does nothing when no closed match still has events', async () => {
    const { service, deleteMany } = harness([]);
    expect(await service.pruneEvents()).toBe(0);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('works through a backlog in bounded batches', async () => {
    const full = (n: number) => Array.from({ length: 200 }, (_, i) => `m-${n}-${i}`);
    // More full batches are waiting than one run takes: 10 per rule, the rest next hour.
    const { service, findMany, deleteMany } = harness(
      Array.from({ length: 25 }, (_, n) => full(n)),
    );
    await service.pruneEvents();
    expect(findMany).toHaveBeenCalledTimes(20);
    expect(deleteMany).toHaveBeenCalledTimes(20);
  });
});

describe('MatchHistoryService.persistExecution: the durable boundary refuses stale live state', () => {
  /** In-memory checkpoint + events with transactional rollback (like PostgreSQL). */
  function fakeDb() {
    let db = {
      checkpoint: null as null | { version: number; state: any },
      events: [] as Array<{ sequence: number; commandId: string; version: number }>,
    };
    const client = (store: typeof db) => ({
      matchCheckpoint: {
        updateMany: async ({ where, data }: any) => {
          if (store.checkpoint && store.checkpoint.version < where.version.lt) {
            store.checkpoint = { version: data.version, state: data.state };
            return { count: 1 };
          }
          return { count: 0 };
        },
        createMany: async ({ data }: any) => {
          if (store.checkpoint) return { count: 0 };
          store.checkpoint = { version: data[0].version, state: data[0].state };
          return { count: 1 };
        },
        // jsonb does not keep key order: hand back the keys reversed.
        findUnique: async () =>
          store.checkpoint && {
            version: store.checkpoint.version,
            state: JSON.parse(
              JSON.stringify(store.checkpoint.state, (_k, v) =>
                v && typeof v === 'object' && !Array.isArray(v)
                  ? Object.fromEntries(Object.entries(v).reverse())
                  : v,
              ),
            ),
          },
      },
      matchEvent: {
        count: async ({ where }: any) =>
          store.events.filter((e) => e.commandId === where.commandId).length,
        createMany: async ({ data }: any) => {
          let count = 0;
          for (const row of data) {
            if (store.events.some((e) => e.sequence === row.sequence)) continue;
            store.events.push(row);
            count += 1;
          }
          return { count };
        },
      },
    });
    const prisma = {
      ...client(db),
      $transaction: async (fn: (tx: any) => Promise<unknown>) => {
        const copy = JSON.parse(JSON.stringify(db));
        const result = await fn(client(copy));
        db = copy; // commit only on success
        Object.assign(prisma, client(db));
        return result;
      },
    } as any;
    return { prisma, read: () => db };
  }
  const state = (version: number, extra: object = {}) => ({
    game: { version, matchId: 'm', dice: version },
    ...extra,
  });
  const ev = (version: number) => [{ type: 'DICE_ROLLED', version }];

  it('saves a continuing command; saving it again (retry, crash) is a no-op', async () => {
    const { prisma, read } = fakeDb();
    const history = new MatchHistoryService(prisma);
    await history.persistExecution({
      matchId: 'm',
      commandId: 'c1',
      state: state(1),
      events: ev(1),
    });
    await history.persistExecution({
      matchId: 'm',
      commandId: 'c1',
      state: state(1),
      events: ev(1),
    });
    expect(read().checkpoint?.version).toBe(1);
    expect(read().events).toHaveLength(1);
  });

  it('an older pending command finished with the latest state is fine', async () => {
    const { prisma, read } = fakeDb();
    const history = new MatchHistoryService(prisma);
    await history.persistExecution({
      matchId: 'm',
      commandId: 'c1',
      state: state(1),
      events: ev(1),
    });
    await history.persistExecution({
      matchId: 'm',
      commandId: 'c2',
      state: state(2),
      events: ev(2),
    });
    // c1 retried late, with the latest state (v2): same checkpoint, already saved.
    await history.persistExecution({
      matchId: 'm',
      commandId: 'c1',
      state: state(2),
      events: ev(1),
      resultingVersion: 1,
    });
    expect(read().checkpoint?.version).toBe(2);
    expect(read().events.map((e) => e.commandId)).toEqual(['c1', 'c2']);
  });

  it('refuses a live state older than the checkpoint (Redis restored from an older save)', async () => {
    const { prisma, read } = fakeDb();
    const history = new MatchHistoryService(prisma);
    await history.persistExecution({
      matchId: 'm',
      commandId: 'c3',
      state: state(3),
      events: ev(3),
    });
    await expect(
      history.persistExecution({ matchId: 'm', commandId: 'x2', state: state(2), events: ev(2) }),
    ).rejects.toThrow('STALE_RUNTIME_STATE');
    expect(read().events.map((e) => e.commandId)).toEqual(['c3']);
  });

  it('refuses a different state at the same version (two branches), whatever the key order', async () => {
    const { prisma, read } = fakeDb();
    const history = new MatchHistoryService(prisma);
    await history.persistExecution({
      matchId: 'm',
      commandId: 'a',
      state: state(4, { roll: 6 }),
      events: ev(4),
    });
    // The same state in another key order is not a conflict.
    await history.persistExecution({
      matchId: 'm',
      commandId: 'a',
      state: { roll: 6, game: { dice: 4, matchId: 'm', version: 4 } } as any,
      events: ev(4),
    });
    await expect(
      history.persistExecution({
        matchId: 'm',
        commandId: 'b',
        state: state(4, { roll: 2 }),
        events: ev(4),
      }),
    ).rejects.toThrow('STALE_RUNTIME_STATE');
    expect(read().events.map((e) => e.commandId)).toEqual(['a']);
  });

  it('refuses events whose positions another command already holds; nothing is written', async () => {
    const { prisma, read } = fakeDb();
    const history = new MatchHistoryService(prisma);
    await history.persistExecution({
      matchId: 'm',
      commandId: 'a',
      state: state(5),
      events: ev(5),
    });
    await expect(
      history.persistExecution({
        matchId: 'm',
        commandId: 'b',
        state: state(6),
        events: ev(5),
        resultingVersion: 5,
      }),
    ).rejects.toThrow('STALE_RUNTIME_STATE');
    expect(read().checkpoint?.version).toBe(5); // rolled back with the events
  });
});
