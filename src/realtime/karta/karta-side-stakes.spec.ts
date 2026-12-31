import { KartaSideStakeService } from './karta-side-stake.service';
import {
  SideStakeRuleError,
  assertCanOffer,
  assertCanTake,
  opposingPlayer,
  sideStakeCap,
  sideStakeOutcome,
} from './karta-side-stakes';
import { KartaTable } from './karta-table.rules';

/** Between rounds: A deals next, C chooses; B and D wait in line. */
function between(extra: Partial<KartaTable> = {}): KartaTable {
  return {
    id: 't1',
    gameId: 'karta',
    gameModeId: 'room',
    stakeMinor: '2000',
    platformFeeBps: 0,
    maxSeats: 4,
    starterId: 'A',
    receiverId: null,
    queue: ['C', 'D', 'B'],
    round: 1,
    matchId: null,
    status: 'BETWEEN',
    nextAt: 0,
    last: null,
    leaving: [],
    createdAt: new Date(0).toISOString(),
    ...extra,
  };
}

const code = (fn: () => unknown) => {
  try {
    fn();
    return 'OK';
  } catch (error) {
    return (error as SideStakeRuleError).code;
  }
};

describe('side stake rules', () => {
  it('anyone seated backs a player of the next round, between rounds only', () => {
    expect(assertCanOffer(between(), 'D', 'C', 1000n, 0)).toEqual({
      starterId: 'A',
      receiverId: 'C',
    });
    expect(code(() => assertCanOffer(between(), 'A', 'A', 1000n, 0))).toBe('OK'); // back yourself
    expect(code(() => assertCanOffer(between({ status: 'PLAYING' }), 'D', 'C', 1000n, 0))).toBe(
      'SIDE_STAKE_CLOSED',
    );
    expect(code(() => assertCanOffer(between(), 'E', 'C', 1000n, 0))).toBe('SIDE_STAKE_NOT_SEATED');
    expect(code(() => assertCanOffer(between(), 'D', 'B', 1000n, 0))).toBe('SIDE_STAKE_PLAYER');
    expect(code(() => assertCanOffer(between({ practice: true }), 'D', 'C', 1000n, 0))).toBe(
      'SIDE_STAKE_NOT_HERE',
    );
  });

  it('amounts: whole birr from 5 up to 10 × the table stake; one open offer each', () => {
    expect(sideStakeCap(between())).toBe(20_000n);
    expect(sideStakeCap(between({ stakeMinor: '500000' }))).toBe(1_000_000n);
    expect(code(() => assertCanOffer(between(), 'D', 'C', 400n, 0))).toBe('SIDE_STAKE_AMOUNT');
    expect(code(() => assertCanOffer(between(), 'D', 'C', 1050n, 0))).toBe('SIDE_STAKE_AMOUNT');
    expect(code(() => assertCanOffer(between(), 'D', 'C', 20_100n, 0))).toBe('SIDE_STAKE_AMOUNT');
    expect(code(() => assertCanOffer(between(), 'D', 'C', 1000n, 1))).toBe('SIDE_STAKE_ONE_OFFER');
  });

  it('the taker backs the other player: never the offerer, never the backed player', () => {
    const offer = {
      round: 2,
      starterId: 'A',
      receiverId: 'C',
      backerId: 'D',
      backedId: 'C',
      status: 'OFFERED' as const,
    };
    expect(opposingPlayer(offer)).toBe('A');
    expect(code(() => assertCanTake(between(), 'A', offer))).toBe('OK');
    expect(code(() => assertCanTake(between(), 'B', offer))).toBe('OK');
    expect(code(() => assertCanTake(between(), 'D', offer))).toBe('SIDE_STAKE_SAME_SIDE');
    expect(code(() => assertCanTake(between(), 'C', offer))).toBe('SIDE_STAKE_SAME_SIDE');
    expect(code(() => assertCanTake(between(), 'A', { ...offer, status: 'MATCHED' }))).toBe(
      'SIDE_STAKE_GONE',
    );
    // The round started (or the pair changed): too late.
    expect(code(() => assertCanTake(between({ status: 'PLAYING' }), 'A', offer))).toBe(
      'SIDE_STAKE_CLOSED',
    );
    expect(code(() => assertCanTake(between({ queue: ['D', 'B'] }), 'A', offer))).toBe(
      'SIDE_STAKE_CLOSED',
    );
  });

  it('the side that backed the winner takes both amounts (less the fee); another pair returns', () => {
    const stake = {
      starterId: 'A',
      receiverId: 'C',
      backerId: 'D',
      backedId: 'C',
      takerId: 'B',
      amountMinor: '5000',
    };
    expect(sideStakeOutcome(stake, ['A', 'C'], 'C', 0)).toEqual({
      payeeId: 'D',
      payoutMinor: 10_000n,
      feeMinor: 0n,
    });
    expect(sideStakeOutcome(stake, ['C', 'A'], 'A', 500)).toEqual({
      payeeId: 'B',
      payoutMinor: 9500n,
      feeMinor: 500n,
    });
    expect(sideStakeOutcome(stake, ['A', 'B'], 'A', 0)).toBeNull();
    expect(sideStakeOutcome({ ...stake, takerId: null }, ['A', 'C'], 'A', 0)).toBeNull();
  });
});

/** In-memory PostgreSQL stand-in: rows, guarded updates, transactions that roll back. */
function fakeDb() {
  let rows: any[] = [];
  let next = 1;
  const matches = new Map<string, any>();
  const matchesWhere = (row: any, where: any) =>
    Object.entries(where).every(([key, value]: [string, any]) => {
      if (value && typeof value === 'object' && 'in' in value) return value.in.includes(row[key]);
      if (value && typeof value === 'object' && 'not' in value) return row[key] !== value.not;
      if (value && typeof value === 'object' && 'lt' in value) return row[key] < value.lt;
      return row[key] === value;
    });
  const kartaSideStake = {
    findMany: async ({ where }: any) =>
      rows.filter((r) => matchesWhere(r, where)).map((r) => ({ ...r })),
    count: async ({ where }: any) => rows.filter((r) => matchesWhere(r, where)).length,
    findUnique: async ({ where }: any) => {
      const row = rows.find((r) => r.id === where.id);
      return row ? { ...row } : null;
    },
    findUniqueOrThrow: async ({ where }: any) => ({ ...rows.find((r) => r.id === where.id) }),
    create: async ({ data }: any) => {
      const row = {
        id: `stake-${next++}`,
        matchId: null,
        takerId: null,
        status: 'OFFERED',
        winnerId: null,
        createdAt: new Date(),
        ...data,
      };
      rows.push(row);
      return { ...row };
    },
    updateMany: async ({ where, data }: any) => {
      const hit = rows.filter((r) => matchesWhere(r, where));
      for (const row of hit) Object.assign(row, data);
      return { count: hit.length };
    },
  };
  const prisma: any = {
    kartaSideStake,
    match: { findUnique: async ({ where }: any) => matches.get(where.id) ?? null },
    $transaction: async (fn: (tx: any) => Promise<unknown>) => {
      const saved = rows.map((r) => ({ ...r }));
      try {
        return await fn(prisma);
      } catch (error) {
        rows = saved;
        throw error;
      }
    },
  };
  return { prisma, rows: () => rows, matches };
}

/** Wallet stand-in with the real rules that matter: balances and idempotency keys. */
function fakeWallet(start: Record<string, bigint>) {
  const available = new Map(Object.entries(start));
  const locked = new Map<string, bigint>();
  const keys: string[] = [];
  const apply = (input: any, availableDelta: bigint, lockedDelta: bigint, need?: 'a' | 'l') => {
    if (keys.includes(input.idempotencyKey)) return;
    const a = available.get(input.userId) ?? 0n;
    const l = locked.get(input.userId) ?? 0n;
    if (need === 'a' && a < input.amountMinor) throw new Error('INSUFFICIENT_BALANCE');
    if (need === 'l' && l < input.amountMinor) throw new Error('INSUFFICIENT_LOCKED_BALANCE');
    available.set(input.userId, a + availableDelta);
    locked.set(input.userId, l + lockedDelta);
    keys.push(input.idempotencyKey);
  };
  return {
    available,
    locked,
    keys,
    wallet: {
      lockFundsInTransaction: async (_tx: unknown, i: any) =>
        apply(i, -(i.amountMinor as bigint), i.amountMinor, 'a'),
      releaseFundsInTransaction: async (_tx: unknown, i: any) =>
        apply(i, i.amountMinor, -(i.amountMinor as bigint), 'l'),
      debitLockedInTransaction: async (_tx: unknown, i: any) =>
        apply(i, 0n, -(i.amountMinor as bigint), 'l'),
      creditAvailableInTransaction: async (_tx: unknown, i: any) => apply(i, i.amountMinor, 0n),
    },
  };
}

describe('KartaSideStakeService (money)', () => {
  const setup = () => {
    const db = fakeDb();
    const money = fakeWallet({ A: 10_000n, B: 10_000n, C: 10_000n, D: 10_000n });
    const service = new KartaSideStakeService(db.prisma, money.wallet as any);
    return { db, money, service };
  };

  it('offer → match → the round ends: the winning side gets both amounts, once', async () => {
    const { db, money, service } = setup();
    const offer = await service.offer(between(), 'D', 'C', 3000n);
    expect(money.available.get('D')).toBe(7000n);
    expect(money.locked.get('D')).toBe(3000n);

    await service.take(between(), 'B', offer.id);
    expect(money.locked.get('B')).toBe(3000n);
    await service.bindRound('t1', 2, 'm2', ['A', 'C']);
    expect(db.rows()[0]).toMatchObject({ status: 'MATCHED', matchId: 'm2', takerId: 'B' });

    expect(await service.resultsOf('m2')).toEqual({}); // still open
    const settled = await service.settleMatch('m2', ['A', 'C'], 'C', 0);
    expect(settled).toHaveLength(1);
    expect(money.available.get('D')).toBe(13_000n); // 7000 + 6000
    expect(money.available.get('B')).toBe(7000n);
    expect(money.locked.get('D')).toBe(0n);
    expect(money.locked.get('B')).toBe(0n);

    // A retry or a second server changes nothing.
    expect(await service.settleMatch('m2', ['A', 'C'], 'C', 0)).toEqual([]);
    // What the wallets really gained and lost, readable again after a retry.
    const results = await service.resultsOf('m2');
    expect(Object.keys(results)).toHaveLength(2);
    for (const [id, net] of Object.entries(results))
      expect(money.available.get(id)! - 10_000n).toBe(net);
    expect(money.available.get('D')).toBe(13_000n);
  });

  it('only one taker wins a race; the other keeps their money', async () => {
    const { db, money, service } = setup();
    const offer = await service.offer(between(), 'D', 'C', 3000n);
    const results = await Promise.allSettled([
      service.take(between(), 'A', offer.id),
      service.take(between(), 'B', offer.id),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const taker = db.rows()[0].takerId;
    const other = taker === 'A' ? 'B' : 'A';
    expect(money.locked.get(taker)).toBe(3000n);
    expect(money.locked.get(other) ?? 0n).toBe(0n);
  });

  it('a taker who cannot cover it changes nothing', async () => {
    const { db, money, service } = setup();
    const offer = await service.offer(between(), 'D', 'C', 3000n);
    money.available.set('B', 1000n);
    await expect(service.take(between(), 'B', offer.id)).rejects.toThrow('INSUFFICIENT_BALANCE');
    expect(db.rows()[0]).toMatchObject({ status: 'OFFERED', takerId: null });
  });

  it('returned: unmatched at the start, a changed pair, a cancelled round, a closed table', async () => {
    const { db, money, service } = setup();
    const unmatched = await service.offer(between(), 'D', 'C', 1000n);
    const matched = await service.offer(between(), 'B', 'A', 2000n);
    await service.take(between(), 'D', matched.id);
    // C dropped out: the round is A against D instead.
    await service.bindRound('t1', 2, 'm2', ['A', 'D']);
    expect(db.rows().map((r) => r.status)).toEqual(['RETURNED', 'RETURNED']);
    expect(money.available.get('D')).toBe(10_000n);
    expect(money.available.get('B')).toBe(10_000n);
    void unmatched;

    const kept = await service.offer(between({ round: 2 }), 'D', 'C', 1000n);
    await service.take(between({ round: 2 }), 'A', kept.id);
    await service.bindRound('t1', 3, 'm3', ['A', 'C']);
    await service.returnMatch('m3');
    expect(db.rows()[2].status).toBe('RETURNED');
    expect(money.locked.get('A')).toBe(0n);

    const open = await service.offer(between({ round: 3 }), 'D', 'C', 1000n);
    await service.returnTable('t1');
    expect(db.rows().find((r) => r.id === open.id).status).toBe('RETURNED');
    expect(money.available.get('D')).toBe(10_000n);
  });

  it('the backer can withdraw an unmatched offer, not a matched one', async () => {
    const { money, service } = setup();
    const offer = await service.offer(between(), 'D', 'C', 1000n);
    await expect(service.withdraw('t1', 'B', offer.id)).rejects.toMatchObject({
      response: { code: 'SIDE_STAKE_GONE' },
    });
    await service.withdraw('t1', 'D', offer.id);
    expect(money.available.get('D')).toBe(10_000n);
    const second = await service.offer(between(), 'D', 'C', 1000n);
    await service.take(between(), 'A', second.id);
    await expect(service.withdraw('t1', 'D', second.id)).rejects.toMatchObject({
      response: { code: 'SIDE_STAKE_GONE' },
    });
  });

  it('after a crash the sweep settles from the stored result, or returns a cancelled round', async () => {
    const { db, money, service } = setup();
    const a = await service.offer(between(), 'D', 'C', 1000n);
    await service.take(between(), 'A', a.id);
    await service.bindRound('t1', 2, 'm2', ['A', 'C']);
    db.matches.set('m2', {
      status: 'FINISHED',
      participants: [{ userId: 'A' }, { userId: 'C' }],
      settlement: { winnerUserId: 'A' },
    });
    await service.sweep(async () => 0);
    expect(db.rows()[0]).toMatchObject({ status: 'SETTLED', winnerId: 'A' });
    expect(money.available.get('A')).toBe(11_000n);

    const b = await service.offer(between({ round: 2 }), 'D', 'C', 1000n);
    await service.take(between({ round: 2 }), 'A', b.id);
    await service.bindRound('t1', 3, 'm3', ['A', 'C']);
    db.matches.set('m3', { status: 'CANCELLED', participants: [], settlement: null });
    await service.sweep(async () => 0);
    expect(db.rows()[1].status).toBe('RETURNED');
    expect(money.locked.get('D')).toBe(0n);
  });
});
