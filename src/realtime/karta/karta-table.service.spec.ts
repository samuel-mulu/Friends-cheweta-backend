import { KARTA_TABLE_V1 } from '../../games/karta';
import { createTestRedis } from '../../test-utils/redis-test.util';
import { KartaTableService } from './karta-table.service';
import {
  afterRound,
  canProposeStake,
  canStart,
  cannotCall,
  leaveOpenRoom,
  resolveCall,
  sitIn,
  sitOut,
  nextRoundSeats,
  upcomingPair,
  withoutPlayer,
  type KartaTable,
} from './karta-table.rules';

/** Runs against a local Redis (REDIS_TEST_URL); the database and sockets are stand-ins. */

const MODE = 'karta-table-50';
const STAKE = 5000n;

function baseTable(extra: Partial<KartaTable> = {}): KartaTable {
  return {
    id: 't1',
    gameId: 'karta',
    gameModeId: MODE,
    stakeMinor: '5000',
    platformFeeBps: 0,
    maxSeats: 4,
    starterId: 'A',
    receiverId: 'B',
    queue: ['C', 'D'],
    round: 1,
    matchId: 'm1',
    status: 'PLAYING',
    nextAt: null,
    stakeChange: null,
    last: null,
    leaving: [],
    createdAt: new Date(0).toISOString(),
    ...extra,
  };
}

describe('Karta table seating rules', () => {
  it('the receiver wins: they start, the next in the queue receives, the loser waits last', () => {
    const between = afterRound(baseTable(), 'B', 'A', '9500', 0, 3000);
    expect(between).toMatchObject({ starterId: 'B', receiverId: null, queue: ['C', 'D', 'A'] });
    expect(nextRoundSeats(between, () => true)).toEqual({
      starterId: 'B',
      receiverId: 'C',
      queue: ['D', 'A'],
      dropped: [],
    });
  });

  it('the starter wins: they keep starting', () => {
    const between = afterRound(baseTable(), 'A', 'B', '9500', 0, 3000);
    expect(nextRoundSeats(between, () => true)).toMatchObject({
      starterId: 'A',
      receiverId: 'C',
      queue: ['D', 'B'],
    });
  });

  it('a loser who left the table is not seated again', () => {
    const between = afterRound(baseTable({ leaving: ['A'] }), 'B', 'A', '9500', 0, 3000);
    expect(between.queue).toEqual(['C', 'D']);
  });

  it('players who cannot play are dropped; fewer than two closes the table', () => {
    const between = afterRound(baseTable(), 'B', 'A', '9500', 0, 3000);
    expect(nextRoundSeats(between, (id) => id !== 'B')).toMatchObject({
      starterId: 'C',
      receiverId: 'D',
      queue: ['A'],
      dropped: ['B'],
    });
    expect(nextRoundSeats(between, (id) => id === 'C')).toBeNull();
  });

  it("the user's example: A deals, B chooses, C and D wait; winners keep dealing, losers go last", () => {
    // A beats B: A deals again, C chooses, the line is D then B.
    let table = afterRound(baseTable(), 'A', 'B', '0', 0, 0);
    let seats = nextRoundSeats(table, () => true)!;
    expect(seats).toMatchObject({ starterId: 'A', receiverId: 'C', queue: ['D', 'B'] });
    // A beats C: D chooses; the line is B then C.
    table = afterRound({ ...table, ...seats, status: 'PLAYING', round: 2 }, 'A', 'C', '0', 0, 0);
    seats = nextRoundSeats(table, () => true)!;
    expect(seats).toMatchObject({ starterId: 'A', receiverId: 'D', queue: ['B', 'C'] });
    // D beats A: D deals, B chooses, A goes to the back.
    table = afterRound({ ...table, ...seats, status: 'PLAYING', round: 3 }, 'D', 'A', '0', 0, 0);
    seats = nextRoundSeats(table, () => true)!;
    expect(seats).toMatchObject({ starterId: 'D', receiverId: 'B', queue: ['C', 'A'] });
  });

  it('rooms: the host starts once someone joined; the next round pair is known between rounds', () => {
    const open = baseTable({
      status: 'OPEN',
      hostId: 'A',
      receiverId: null,
      queue: [],
      round: 0,
      matchId: null,
    });
    expect(canStart(open, 'A')).toBe(false); // alone
    const two = { ...open, queue: ['B'] };
    expect(canStart(two, 'A')).toBe(true);
    expect(canStart(two, 'B')).toBe(false); // not the host
    expect(upcomingPair(two)).toEqual({ starterId: 'A', receiverId: 'B' });
    // The host leaves before the start: the next seated player hosts.
    expect(leaveOpenRoom({ ...two, queue: ['B', 'C'] }, 'A')).toMatchObject({
      starterId: 'B',
      hostId: 'B',
      queue: ['C'],
    });
    expect(leaveOpenRoom(open, 'A').status).toBe('CLOSED');
  });

  it('only the two players of the round (or of the next one) may change the stake', () => {
    const playing = baseTable();
    expect(canProposeStake(playing, 'A')).toBe(true);
    expect(canProposeStake(playing, 'C')).toBe(false);
    const between = afterRound(playing, 'A', 'B', '0', 0, 0); // next: A vs C
    expect(canProposeStake(between, 'C')).toBe(true);
    expect(canProposeStake(between, 'B')).toBe(false);
    expect(canProposeStake({ ...between, practice: true }, 'A')).toBe(false);
  });

  it('a starter leaving between rounds hands the deal to the first in the queue', () => {
    const between = afterRound(baseTable(), 'B', 'A', '9500', 0, 3000);
    expect(withoutPlayer(between, 'B')).toMatchObject({ starterId: 'C', queue: ['D', 'A'] });
    expect(withoutPlayer(between, 'D').queue).toEqual(['C', 'A']);
  });
});

describe('Karta stake call ("who\'s in?") and sitting out', () => {
  /** A dealt and won round 1; the line is A (deals), C (chooses next), D, B. */
  const between = (extra: Partial<KartaTable> = {}) =>
    baseTable({
      status: 'BETWEEN',
      receiverId: null,
      matchId: null,
      queue: ['C', 'D', 'B'],
      ...extra,
    });
  const call = (answers: Record<string, 'IN' | 'OUT'>, by = 'C') => ({
    amountMinor: '10000',
    byUserId: by,
    answers,
    endsAt: 0,
  });

  it('two or more In: the new stake applies; those Out (or silent) sit out and keep their seat', () => {
    const next = resolveCall(between({ call: call({ A: 'IN', D: 'OUT' }) }));
    expect(next).toMatchObject({
      stakeMinor: '10000',
      starterId: 'A',
      queue: ['C'],
      bench: ['D', 'B'],
      call: null,
      lastCall: { passed: true, inIds: ['A', 'C'], outIds: ['D', 'B'] },
    });
  });

  it('a dealer who is Out hands the deal to the first In in line', () => {
    const next = resolveCall(between({ call: call({ A: 'OUT', D: 'IN', B: 'IN' }) }));
    expect(next).toMatchObject({ starterId: 'C', queue: ['D', 'B'], bench: ['A'] });
  });

  it('fewer than two In: nothing changes', () => {
    const table = between({ call: call({ A: 'OUT', D: 'OUT' }) });
    const next = resolveCall(table);
    expect(next).toMatchObject({
      stakeMinor: '5000',
      starterId: 'A',
      queue: ['C', 'D', 'B'],
      call: null,
    });
    expect(next.lastCall).toMatchObject({ passed: false });
  });

  it('someone sitting out who says In comes back at the back of the line', () => {
    const next = resolveCall(
      between({ queue: ['C', 'D'], bench: ['B'], call: call({ A: 'IN', D: 'IN', B: 'IN' }) }),
    );
    expect(next).toMatchObject({ starterId: 'A', queue: ['C', 'D', 'B'], bench: [] });
  });

  it('who may call: anyone in the line, once a round, one call at a time, never in practice', () => {
    expect(cannotCall(between(), 'D')).toBeNull();
    expect(cannotCall(baseTable(), 'C')).toBeNull(); // during a round: decided after it
    expect(cannotCall(between({ call: call({}) }), 'D')).toBe('TABLE_CALL_OPEN');
    expect(cannotCall(between({ callRounds: { D: 1 } }), 'D')).toBe('TABLE_CALL_USED');
    expect(cannotCall(between({ queue: ['C', 'D'], bench: ['B'] }), 'B')).toBe('TABLE_SITTING_OUT');
    expect(cannotCall(between({ practice: true }), 'A')).toBe('TABLE_PRACTICE');
    expect(cannotCall(baseTable({ status: 'OPEN' }), 'A')).toBe('TABLE_NOT_STARTED');
  });

  it('sitting out: free, keeps the seat; not mid-round; two must stay in; back in at the end of the line', () => {
    expect(sitOut(between(), 'D')).toMatchObject({ queue: ['C', 'B'], bench: ['D'] });
    expect(sitOut(between(), 'A')).toMatchObject({
      starterId: 'C',
      queue: ['D', 'B'],
      bench: ['A'],
    });
    expect(sitOut(baseTable(), 'B')).toBe('TABLE_IN_ROUND');
    expect(sitOut(baseTable(), 'C')).toMatchObject({ queue: ['D'], bench: ['C'] }); // waiting, mid-round: fine
    expect(sitOut(between({ queue: ['C'], bench: ['D'] }), 'C')).toBe('TABLE_NEED_TWO');
    expect(sitIn(between({ queue: ['C'], bench: ['D'] }), 'D')).toMatchObject({
      queue: ['C', 'D'],
      bench: [],
    });
  });

  it('when the line drops to one while others sit out, the room waits (its dealer hosts it)', () => {
    const next = withoutPlayer(between({ queue: ['C'], bench: ['D'] }), 'C');
    expect(next).toMatchObject({
      status: 'OPEN',
      starterId: 'A',
      hostId: 'A',
      queue: [],
      bench: ['D'],
    });
    expect(canStart(sitIn(next, 'D'), 'A')).toBe(true);
  });
});

async function harness() {
  const { redis, cleanup } = await createTestRedis();
  const balances = new Map<string, bigint>(
    ['A', 'B', 'C', 'D', 'E'].map((id) => [id, 100_000n] as const),
  );
  const online = new Set(['A', 'B', 'C', 'D', 'E']);
  const contexts = new Map<string, any>();
  const matches = new Map<string, any>();

  const gameModes = new Map<string, any>([
    [
      'KARTA_1V1_10',
      { id: 'karta-1v1', gameId: 'karta', platformFeeBps: 0, turnDurationSeconds: 15 },
    ],
  ]);
  const created: any[] = [];
  const prisma = {
    wallet: {
      findUnique: jest.fn(async ({ where }: any) => ({
        availableBalance: balances.get(where.userId) ?? 0n,
      })),
    },
    matchParticipant: { findFirst: jest.fn(async () => null) },
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        (where.id.in as string[]).map((id) => ({ id, fullName: `Player ${id}` })),
      ),
    },
    gameMode: {
      findFirst: jest.fn(async () => gameModes.get('KARTA_1V1_10')),
      findUnique: jest.fn(async ({ where }: any) => gameModes.get(where.code) ?? null),
      upsert: jest.fn(async ({ where, create }: any) => {
        const mode = { id: 'karta-room', enabled: true, ...create };
        gameModes.set(where.code, mode);
        return mode;
      }),
    },
    match: {
      findUnique: jest.fn(async () => ({ status: 'FINISHED' })),
      create: jest.fn(async ({ data }: any) => {
        const existing = created.find((m) => m.matchmakingKey === data.matchmakingKey);
        if (existing) return existing;
        const match = { id: `practice-${created.length + 1}`, sessionCode: 'S', ...data };
        created.push(match);
        return match;
      }),
    },
    matchSettlement: { findUnique: jest.fn(async () => ({ payoutAmountMinor: 9500n })) },
  };
  const lobby = {
    leave: jest.fn(async () => ({})),
    getContext: jest.fn(async (id: string) => contexts.get(id) ?? null),
  };
  const matchCreation = {
    createSecuredMatch: jest.fn(async (input: any) => {
      const existing = matches.get(input.matchmakingKey);
      if (existing) return existing;
      const match = { id: `match-${matches.size + 2}`, ...input };
      matches.set(input.matchmakingKey, match);
      return match;
    }),
  };
  const settlement = { settleMatchResult: jest.fn(async () => ({})) };
  const presence = { isOnline: jest.fn(async (id: string) => online.has(id)) };
  const publisher = {
    publishUser: jest.fn(),
    publishLobby: jest.fn(),
    publishLobbyGame: jest.fn(),
  };
  const runtime = {
    onExecuted: jest.fn(() => () => undefined),
    getSnapshot: jest.fn(async (matchId: string) => ({ game: { matchId } })),
  };
  const turnTimer = { forfeitAbsent: jest.fn(async () => undefined) };
  /** In-memory side stakes: offers per round; the money is KartaSideStakeService's own test. */
  const offers = new Map<string, number>();
  const sideStakes = {
    offer: jest.fn(async (table: any) => {
      const key = `${table.id}:${table.round + 1}`;
      offers.set(key, (offers.get(key) ?? 0) + 1);
    }),
    take: jest.fn(async (table: any) => offers.set(`${table.id}:${table.round + 1}`, 0)),
    withdraw: jest.fn(async () => undefined),
    withdrawAllOf: jest.fn(async () => undefined),
    hasOpenOffers: jest.fn(
      async (id: string, round: number) => (offers.get(`${id}:${round}`) ?? 0) > 0,
    ),
    forRound: jest.fn(async () => []),
    bindRound: jest.fn(async () => undefined),
    settleMatch: jest.fn(async () => []),
    returnMatch: jest.fn(async () => undefined),
    returnTable: jest.fn(async () => undefined),
    sweep: jest.fn(async () => undefined),
  };
  const joins = { markJoined: jest.fn(async () => undefined) };

  const service = new KartaTableService(
    redis,
    prisma as any,
    lobby as any,
    matchCreation as any,
    settlement as any,
    presence as any,
    publisher as any,
    runtime as any,
    turnTimer as any,
    sideStakes as any,
    joins as any,
  );

  /** Open a table from a first round between A (seat 0, starter) and B. */
  const open = async () =>
    (await service.open({
      id: 'm1',
      rulesVersion: KARTA_TABLE_V1,
      gameId: 'karta',
      gameModeId: MODE,
      stakeAmountMinor: STAKE.toString(),
      platformFeeBps: 500,
      gameMode: { playerCount: 4 },
      participants: [
        { userId: 'A', seat: 0 },
        { userId: 'B', seat: 1 },
      ],
    }))!;

  /** The round's match ended with [winner, loser]. */
  const roundEnds = (matchId: string, winnerOrder: string[], finishReason = 'SCORE') =>
    service.onRoundFinished({
      game: { matchId, rulesVersion: KARTA_TABLE_V1, phase: 'FINISHED', winnerOrder, finishReason },
      secret: { seed: 's' },
    } as any);

  /** Let the pause (by default) pass and start the next round. */
  const nextRound = async (tableId: string, afterMs = 10_000) => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + afterMs);
    try {
      await service.startNextRound(tableId);
    } finally {
      clock.mockRestore();
    }
  };

  return {
    service,
    redis,
    cleanup,
    balances,
    online,
    contexts,
    matchCreation,
    publisher,
    turnTimer,
    sideStakes,
    prisma,
    created,
    joins,
    open,
    roundEnds,
    nextRound,
    mine: (id: string) => service.mine(id),
  };
}

describe('KartaTableService (real Redis)', () => {
  let h: Awaited<ReturnType<typeof harness>>;
  beforeEach(async () => {
    h = await harness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('players join the back of the queue mid-game until the table is full', async () => {
    const table = await h.open();
    await h.service.join('C', table.id);
    const view = await h.service.join('D', table.id);
    expect(view).toMatchObject({
      starterId: 'A',
      receiverId: 'B',
      queue: ['C', 'D'],
      freeSeats: 0,
    });
    expect(view.players.map((p) => p.userId)).toEqual(['A', 'B', 'C', 'D']);
    await expect(h.service.join('E', table.id)).rejects.toMatchObject({
      response: { code: 'TABLE_FULL' },
    });
    expect(await h.service.openTables([MODE])).toEqual([]);
  });

  it('a player who cannot cover the stake cannot sit down', async () => {
    const table = await h.open();
    h.balances.set('C', 100n);
    await expect(h.service.join('C', table.id)).rejects.toMatchObject({
      response: { code: 'INSUFFICIENT_BALANCE_FOR_MATCH' },
    });
  });

  it('B wins: B starts, C receives, the queue is D then A; the next round is created once', async () => {
    const table = await h.open();
    await h.service.join('C', table.id);
    await h.service.join('D', table.id);

    await h.roundEnds('m1', ['B', 'A']);
    expect(await h.mine('A')).toMatchObject({
      status: 'BETWEEN',
      starterId: 'B',
      queue: ['C', 'D', 'A'],
      last: { winnerId: 'B', loserId: 'A', payoutMinor: '9500' },
    });

    await Promise.all([h.nextRound(table.id), h.nextRound(table.id)]);
    expect(h.matchCreation.createSecuredMatch).toHaveBeenCalledTimes(1);
    expect(h.matchCreation.createSecuredMatch).toHaveBeenCalledWith(
      expect.objectContaining({
        playerIds: ['B', 'C'],
        stakeAmountMinor: STAKE,
        matchmakingKey: `karta-table:${table.id}:2`,
      }),
    );
    expect(await h.mine('D')).toMatchObject({
      status: 'PLAYING',
      round: 2,
      starterId: 'B',
      receiverId: 'C',
      queue: ['D', 'A'],
    });
    expect(h.publisher.publishUser).toHaveBeenCalledWith(
      'C',
      'match:ready',
      expect.anything(),
      expect.any(String),
    );
  });

  it('a round that ends twice (retry) rotates once', async () => {
    const table = await h.open();
    await h.service.join('C', table.id);
    await h.roundEnds('m1', ['A', 'B']);
    await h.roundEnds('m1', ['A', 'B']);
    expect(await h.mine('A')).toMatchObject({ starterId: 'A', queue: ['C', 'B'] });
  });

  it('players who went offline or cannot cover the stake are removed before the next round', async () => {
    const table = await h.open();
    await h.service.join('C', table.id);
    await h.service.join('D', table.id);
    await h.roundEnds('m1', ['B', 'A']);
    h.balances.set('C', 100n);
    h.online.delete('D');

    await h.nextRound(table.id);
    expect(await h.mine('A')).toMatchObject({ starterId: 'B', receiverId: 'A', queue: [] });
    expect(await h.mine('C')).toBeNull();
    expect(h.publisher.publishUser).toHaveBeenCalledWith('C', 'karta:table:removed', {
      tableId: table.id,
      reason: 'INSUFFICIENT_BALANCE',
    });
    expect(h.publisher.publishUser).toHaveBeenCalledWith('D', 'karta:table:removed', {
      tableId: table.id,
      reason: 'OFFLINE',
    });
  });

  it('the two players agree to raise the stake; it applies from the next round', async () => {
    const table = await h.open();
    await h.service.join('C', table.id);
    await expect(h.service.proposeRaise('C', 10_000)).rejects.toMatchObject({
      response: { code: 'TABLE_NOT_IN_ROUND' },
    });
    await expect(h.service.proposeStake('A', 5_000)).rejects.toMatchObject({
      response: { code: 'TABLE_STAKE_INVALID' },
    });
    await expect(h.service.proposeStake('A', 7_050)).rejects.toMatchObject({
      response: { code: 'TABLE_STAKE_INVALID' },
    });
    await h.service.proposeRaise('A', 10_000);
    await expect(h.service.answerRaise('A', true)).rejects.toMatchObject({
      response: { code: 'TABLE_NO_RAISE' },
    });
    expect(await h.service.answerRaise('B', true)).toMatchObject({
      stakeMinor: '10000',
      stakeChange: null,
    });

    await h.roundEnds('m1', ['A', 'B']);
    await h.nextRound(table.id);
    expect(h.matchCreation.createSecuredMatch).toHaveBeenCalledWith(
      expect.objectContaining({ playerIds: ['A', 'C'], stakeAmountMinor: 10_000n }),
    );
  });

  it('a declined raise keeps the stake', async () => {
    await h.open();
    await h.service.proposeRaise('B', 10_000);
    expect(await h.service.answerRaise('A', false)).toMatchObject({ stakeMinor: '5000' });
  });

  it('leaving: waiting players go at once; a player in the round resigns it and is not seated again', async () => {
    const table = await h.open();
    await h.service.join('C', table.id);
    await h.service.join('D', table.id);

    await h.service.leave('D');
    expect(await h.mine('D')).toBeNull();
    expect((await h.mine('A'))?.queue).toEqual(['C']);

    await h.service.leave('A');
    expect(h.turnTimer.forfeitAbsent).toHaveBeenCalledWith('m1', 'A');
    await h.roundEnds('m1', ['B', 'A'], 'RESIGN');
    expect(await h.mine('A')).toBeNull();
    expect(await h.mine('B')).toMatchObject({ starterId: 'B', queue: ['C'] });
  });

  it('the table closes when fewer than two players are left', async () => {
    const table = await h.open();
    await h.roundEnds('m1', ['B', 'A'], 'RESIGN');
    await h.nextRound(table.id);
    expect(await h.mine('B')).toBeNull();
    expect(h.publisher.publishUser).toHaveBeenCalledWith('B', 'karta:table:closed', {
      tableId: table.id,
    });
  });

  it('"I\'m ready" at a table stake takes a free seat at an open table', async () => {
    const table = await h.open();
    h.contexts.set('E', { gameModeId: MODE, state: 'READY' });
    expect(await h.service.seatReady('E')).toMatchObject({ id: table.id, queue: ['E'] });
    h.contexts.set('C', { gameModeId: 'another-stake', state: 'READY' });
    expect(await h.service.seatReady('C')).toBeNull();
  });

  it('only players seated at the table may watch its round', async () => {
    const table = await h.open();
    await h.service.join('C', table.id);
    expect(await h.service.canWatch('m1', 'C')).toBe(true);
    expect(await h.service.canWatch('m1', 'E')).toBe(false);
  });

  describe('player-made rooms', () => {
    it('create → join → the host starts → round 1 is the host against the first to join', async () => {
      const room = await h.service.create('A', { stakeMinor: 2000, maxSeats: 3 });
      expect(room).toMatchObject({
        status: 'OPEN',
        hostId: 'A',
        starterId: 'A',
        stakeMinor: '2000',
        freeSeats: 2,
      });
      expect((await h.service.liveRooms('karta')).map((r) => r.id)).toEqual([room.id]);
      await expect(h.service.start('A')).rejects.toMatchObject({
        response: { code: 'TABLE_CANNOT_START' },
      });

      await h.service.join('B', room.id);
      await expect(h.service.start('B')).rejects.toMatchObject({
        response: { code: 'TABLE_CANNOT_START' },
      });
      expect(await h.service.start('A')).toMatchObject({ status: 'BETWEEN' });
      await h.nextRound(room.id);
      expect(h.matchCreation.createSecuredMatch).toHaveBeenCalledWith(
        expect.objectContaining({
          gameModeId: 'karta-room',
          playerIds: ['A', 'B'],
          stakeAmountMinor: 2000n,
          matchmakingKey: `karta-table:${room.id}:1`,
        }),
      );
      expect(await h.mine('B')).toMatchObject({
        status: 'PLAYING',
        round: 1,
        starterId: 'A',
        receiverId: 'B',
      });

      // Joining mid-game: the back of the line; full rooms leave the live list.
      expect(await h.service.join('C', room.id)).toMatchObject({ queue: ['C'], freeSeats: 0 });
      expect(await h.service.liveRooms('karta')).toEqual([]);
    });

    it('a full room starts by itself', async () => {
      const room = await h.service.create('A', { stakeMinor: 1000, maxSeats: 2 });
      expect(await h.service.join('B', room.id)).toMatchObject({ status: 'BETWEEN' });
    });

    it('stakes and seats are checked when a room is made', async () => {
      await expect(h.service.create('A', { stakeMinor: 250, maxSeats: 3 })).rejects.toMatchObject({
        response: { code: 'CUSTOM_STAKE_INVALID' },
      });
      await expect(h.service.create('A', { stakeMinor: 1000, maxSeats: 5 })).rejects.toMatchObject({
        response: { code: 'TABLE_SEATS_INVALID' },
      });
      h.balances.set('A', 500n);
      await expect(h.service.create('A', { stakeMinor: 1000, maxSeats: 3 })).rejects.toMatchObject({
        response: { code: 'INSUFFICIENT_BALANCE_FOR_MATCH' },
      });
    });

    it('someone who went away leaves a room that has not started; an empty room closes', async () => {
      const room = await h.service.create('A', { stakeMinor: 1000, maxSeats: 4 });
      await h.service.join('B', room.id);
      h.online.delete('A');
      const [listed] = await h.service.liveRooms('karta');
      expect(listed).toMatchObject({ hostId: 'B', starterId: 'B', queue: [] });
      h.online.delete('B');
      expect(await h.service.liveRooms('karta')).toEqual([]);
    });
  });

  describe('between rounds: stop until agreement', () => {
    /** A beat B; next round A deals, C chooses. */
    const afterFirstRound = async () => {
      const table = await h.open();
      await h.service.join('C', table.id);
      await h.roundEnds('m1', ['A', 'B']);
      return table.id;
    };

    it('a lower stake asked between rounds holds the next round until the other agrees', async () => {
      const tableId = await afterFirstRound();
      await expect(h.service.proposeStake('B', 2000)).rejects.toMatchObject({
        response: { code: 'TABLE_NOT_IN_ROUND' },
      });
      expect(await h.service.proposeStake('C', 2000)).toMatchObject({
        stakeChange: { amountMinor: '2000', byUserId: 'C' },
        holdUntil: expect.any(Number),
      });
      await h.nextRound(tableId); // 10 s later: still waiting for A
      expect(await h.mine('A')).toMatchObject({ status: 'BETWEEN' });

      expect(await h.service.answerStake('A', true)).toMatchObject({ stakeMinor: '2000' });
      await h.nextRound(tableId);
      expect(h.matchCreation.createSecuredMatch).toHaveBeenLastCalledWith(
        expect.objectContaining({ playerIds: ['A', 'C'], stakeAmountMinor: 2000n }),
      );
    });

    it('an unanswered change never stalls the table: the round starts at the old stake', async () => {
      const tableId = await afterFirstRound();
      await h.service.proposeStake('A', 20_000);
      await h.nextRound(tableId, 25_000);
      expect(await h.mine('A')).toMatchObject({
        status: 'PLAYING',
        stakeMinor: '5000',
        stakeChange: null,
      });
    });

    it('an open side-stake offer holds the round; once matched it starts and the stakes join it', async () => {
      const tableId = await afterFirstRound();
      expect(h.sideStakes.settleMatch).toHaveBeenCalledWith('m1', ['A', 'B'], 'A', 500);
      await h.service.offerSideStake('B', 'C', 1000);
      await h.nextRound(tableId);
      expect(await h.mine('A')).toMatchObject({ status: 'BETWEEN' });

      await h.service.takeSideStake('A', 'stake-1');
      await h.nextRound(tableId);
      const table = await h.mine('A');
      expect(table).toMatchObject({ status: 'PLAYING', round: 2, starterId: 'A', receiverId: 'C' });
      expect(h.sideStakes.bindRound).toHaveBeenCalledWith(tableId, 2, table!.matchId, ['A', 'C']);
    });

    it('a table that closes gives every open side stake back', async () => {
      const table = await h.open();
      await h.roundEnds('m1', ['B', 'A'], 'RESIGN');
      await h.nextRound(table.id);
      expect(h.sideStakes.returnTable).toHaveBeenCalledWith(table.id);
    });
  });

  describe('stake call', () => {
    /** A, B, C, D seated; A beat B: next A deals, C chooses, then D, B. */
    const fourAfterRoundOne = async () => {
      const table = await h.open();
      await h.service.join('C', table.id);
      await h.service.join('D', table.id);
      await h.roundEnds('m1', ['A', 'B']);
      return table.id;
    };

    it('a call pauses the next round; the last answer decides it; those Out sit out', async () => {
      const tableId = await fourAfterRoundOne();
      expect(await h.service.callStake('C', 10_000)).toMatchObject({
        call: { amountMinor: '10000', byUserId: 'C', answers: {} },
      });
      await expect(h.service.callStake('D', 2000)).rejects.toMatchObject({
        response: { code: 'TABLE_CALL_OPEN' },
      });
      await h.nextRound(tableId); // the pause is over, but answers are not in
      expect(await h.mine('A')).toMatchObject({ status: 'BETWEEN', call: { byUserId: 'C' } });

      await h.service.answerCall('A', 'IN');
      await h.service.answerCall('B', 'IN');
      const decided = await h.service.answerCall('D', 'OUT');
      expect(decided).toMatchObject({
        stakeMinor: '10000',
        call: null,
        queue: ['C', 'B'],
        bench: ['D'],
        lastCall: { passed: true, outIds: ['D'] },
      });
      await h.nextRound(tableId);
      expect(h.matchCreation.createSecuredMatch).toHaveBeenLastCalledWith(
        expect.objectContaining({ playerIds: ['A', 'C'], stakeAmountMinor: 10_000n }),
      );
      expect(await h.mine('D')).toMatchObject({ status: 'PLAYING', bench: ['D'], lastCall: null });
    });

    it('In needs the money for the called stake; sitting back in needs the current one', async () => {
      await fourAfterRoundOne();
      h.balances.set('B', 6000n);
      await h.service.callStake('C', 10_000);
      await expect(h.service.answerCall('B', 'IN')).rejects.toMatchObject({
        response: { code: 'INSUFFICIENT_BALANCE_FOR_MATCH' },
      });
      await h.service.answerCall('B', 'OUT');
      await h.service.answerCall('A', 'IN');
      await h.service.answerCall('D', 'IN');
      await expect(h.service.sitIn('B')).rejects.toMatchObject({
        response: { code: 'INSUFFICIENT_BALANCE_FOR_MATCH' },
      });
      h.balances.set('B', 20_000n);
      expect(await h.service.sitIn('B')).toMatchObject({ queue: ['C', 'D', 'B'], bench: [] });
    });

    it('a call made during a round is decided after it; silence counts as Out', async () => {
      const table = await h.open();
      await h.service.join('C', table.id);
      await h.service.callStake('A', 2000);
      await h.service.answerCall('C', 'IN');
      await h.roundEnds('m1', ['A', 'B']);
      await h.nextRound(table.id, 5000); // B gets time after the round
      expect(await h.mine('A')).toMatchObject({ status: 'BETWEEN', call: { byUserId: 'A' } });
      await h.nextRound(table.id, 25_000); // past the 20 s answer window
      expect(await h.mine('A')).toMatchObject({ stakeMinor: '2000', bench: ['B'], call: null });
    });

    it('a failed call changes nothing and the table plays on', async () => {
      const tableId = await fourAfterRoundOne();
      await h.service.callStake('C', 50_000);
      for (const id of ['A', 'B', 'D']) await h.service.answerCall(id, 'OUT');
      expect(await h.mine('C')).toMatchObject({
        stakeMinor: '5000',
        bench: [],
        lastCall: { passed: false },
      });
      await h.nextRound(tableId);
      expect(await h.mine('C')).toMatchObject({
        status: 'PLAYING',
        starterId: 'A',
        receiverId: 'C',
      });
    });

    it('sitting out between rounds; when only one is left in line the room waits, then starts again', async () => {
      const table = await h.open();
      await h.service.join('C', table.id);
      await h.roundEnds('m1', ['A', 'B']);
      expect(await h.service.sitOut('B')).toMatchObject({ queue: ['C'], bench: ['B'] });
      await expect(h.service.sitOut('C')).rejects.toMatchObject({
        response: { code: 'TABLE_NEED_TWO' },
      });
      await h.service.leave('C');
      expect(await h.mine('A')).toMatchObject({
        status: 'OPEN',
        hostId: 'A',
        queue: [],
        bench: ['B'],
      });
      await h.service.sitIn('B');
      expect(await h.service.start('A')).toMatchObject({ status: 'BETWEEN', queue: ['B'] });
    });
  });

  describe('practice tables (bots)', () => {
    it('rounds are free matches; bots wait in line and play their own rounds', async () => {
      const view = await h.service.createPractice('A', ['bot1', 'bot2']);
      expect(view).toMatchObject({ practice: true, status: 'BETWEEN', queue: ['bot1', 'bot2'] });
      expect(await h.service.liveRooms('karta')).toEqual([]);

      await h.nextRound(view.id);
      expect(h.matchCreation.createSecuredMatch).not.toHaveBeenCalled();
      expect(h.created[0]).toMatchObject({
        stakeAmountMinor: 0n,
        source: 'PRACTICE',
        matchmakingKey: `karta-table:${view.id}:1`,
      });
      expect(h.joins.markJoined).toHaveBeenCalledWith(h.created[0].id, 'bot1');
      expect(await h.mine('A')).toMatchObject({
        starterId: 'A',
        receiverId: 'bot1',
        queue: ['bot2'],
      });

      // The person loses: the bots play the next round while they wait.
      await h.roundEnds(h.created[0].id, ['bot1', 'A']);
      await h.nextRound(view.id);
      expect(await h.mine('A')).toMatchObject({
        starterId: 'bot1',
        receiverId: 'bot2',
        queue: ['A'],
      });
      expect(h.sideStakes.settleMatch).not.toHaveBeenCalled();
      await expect(h.service.proposeStake('A', 1000)).rejects.toMatchObject({
        response: { code: 'TABLE_NOT_IN_ROUND' },
      });
    });

    it('when the person leaves, the table closes and the round in play ends', async () => {
      const view = await h.service.createPractice('A', ['bot1', 'bot2']);
      await h.nextRound(view.id);
      await h.service.leave('A');
      expect(h.turnTimer.forfeitAbsent).toHaveBeenCalledWith(h.created[0].id, 'A');
      expect(await h.mine('A')).toBeNull();
      expect(h.sideStakes.returnTable).not.toHaveBeenCalled();
    });
  });
});
