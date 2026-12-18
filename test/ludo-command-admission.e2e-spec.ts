import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { io, Socket } from 'socket.io-client';
import { GameEntryService } from '../src/game-entry/game-entry.service';
import { CryptoDiceProvider } from '../src/games/ludo/dice/crypto-dice.provider';
import { LudoRuntimeCommand } from '../src/games/ludo/runtime';
import { UserRole } from '../src/generated/prisma/enums';
import { MatchHistoryService } from '../src/match-history/match-history.service';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  LudoRuntimeRepository,
  LudoRuntimeService,
} from '../src/realtime/ludo/ludo-runtime.service';
import { RedisIoAdapter } from '../src/realtime/redis-io.adapter';
import { RedisService } from '../src/redis/redis.service';
import { SettlementService } from '../src/settlement/settlement.service';

const database = process.env.CHEWETA_RUNTIME_TEST_DATABASE_URL;
const redisUrl = process.env.REDIS_TEST_URL ?? 'redis://127.0.0.1:6379';
const describeDb = database ? describe : describe.skip;

describeDb('Ludo command admission on PostgreSQL and Redis', () => {
  jest.setTimeout(40_000);
  const prefix = 'ludo-command-test-' + randomUUID();
  const key = 'ludo-admission-local-access-key-32';
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  let history: MatchHistoryService;
  let settlement: SettlementService;
  let store: LudoRuntimeRepository;
  let runtime: LudoRuntimeService;
  let gameId: string;
  let modeId: string;
  const sockets = new Set<Socket>();
  const fixtureIds: string[] = [];
  const userIds: string[] = [];
  const redisConnections: Array<Awaited<ReturnType<RedisService['createConnectedDuplicate']>>> = [];

  beforeAll(async () => {
    const postgres = new URL(database!);
    const cache = new URL(redisUrl);
    const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);
    if (
      !loopback(postgres.hostname) ||
      postgres.pathname !== '/cheweta_runtime_test' ||
      !loopback(cache.hostname)
    ) {
      throw new Error('Use a disposable local cheweta_runtime_test database and local Redis.');
    }
    Object.assign(process.env, {
      NODE_ENV: 'test',
      DATABASE_URL: database,
      REDIS_URL: redisUrl,
      REDIS_KEY_PREFIX: prefix,
      JWT_ACCESS_SECRET: key,
      JWT_REFRESH_SECRET: 'ludo-admission-local-refresh-key-32',
      GEEZSMS_ENABLED: 'false',
      LIVEKIT_URL: '',
      LIVEKIT_API_KEY: '',
      LIVEKIT_API_SECRET: '',
    });
    const { AppModule } = await import('../src/app.module');
    app = (
      await Test.createTestingModule({ imports: [AppModule] }).compile()
    ).createNestApplication();
    app.useLogger(false);
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    history = app.get(MatchHistoryService);
    settlement = app.get(SettlementService);
    store = app.get(LudoRuntimeRepository);
    runtime = app.get(LudoRuntimeService);
    await redis.connect();
    const duplicate = redis.createConnectedDuplicate.bind(redis);
    jest.spyOn(redis, 'createConnectedDuplicate').mockImplementation(async () => {
      const client = await duplicate();
      redisConnections.push(client);
      return client;
    });
    const adapter = new RedisIoAdapter(app, redis, app.get(ConfigService));
    await adapter.connectToRedis();
    app.useWebSocketAdapter(adapter);
    await app.listen(0, '127.0.0.1');

    gameId = (
      await prisma.game.upsert({
        where: { code: 'LUDO' },
        update: {},
        create: { code: 'LUDO', name: 'Ludo test' },
      })
    ).id;
    modeId = (
      await prisma.gameMode.create({
        data: {
          gameId,
          code: prefix,
          name: 'Admission test',
          playerCount: 2,
          stakeAmountMinor: 0,
          platformFeeBps: 0,
          turnDurationSeconds: 60,
          rulesVersion: 'LUDO_CLASSIC_V3',
        },
      })
    ).id;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const socket of sockets) socket.disconnect();
    sockets.clear();
    await runtime?.flushPersistence();
  });

  afterAll(async () => {
    if (modeId) {
      const matches = { in: fixtureIds };
      await prisma.matchSettlement.deleteMany({ where: { matchId: matches } });
      await prisma.matchEvent.deleteMany({ where: { matchId: matches } });
      await prisma.matchCheckpoint.deleteMany({ where: { matchId: matches } });
      await prisma.matchEntry.deleteMany({ where: { matchId: matches } });
      await prisma.matchParticipant.deleteMany({ where: { matchId: matches } });
      await prisma.match.deleteMany({ where: { id: matches } });
      await prisma.gameMode.delete({ where: { id: modeId } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      for await (const keys of redis.raw().scanIterator({ MATCH: prefix + ':*' })) {
        const batch = Array.isArray(keys) ? keys : [keys];
        if (batch.length) await redis.raw().del(batch);
      }
    }
    await app?.close();
    for (const client of redisConnections) if (client.isOpen) await client.quit();
  });

  async function fixture(ruleset = 'TRADITIONAL') {
    const [a, b] = [randomUUID(), randomUUID()];
    userIds.push(a, b);
    await prisma.user.createMany({
      data: [a, b].map((id) => ({
        id,
        phoneNumber: id,
        fullName: id,
        passwordHash: 'test-fixture',
      })),
    });
    const match = await prisma.match.create({
      data: {
        gameId,
        gameModeId: modeId,
        status: 'READY',
        source: 'PRACTICE',
        rulesVersion: 'LUDO_CLASSIC_V3',
        ruleset,
        tokensToWin: 1,
        stakeAmountMinor: 0,
        platformFeeBps: 0,
        entrySecuredAt: new Date(),
        participants: {
          create: [
            { userId: a, seat: 0, color: 'RED' },
            { userId: b, seat: 1, color: 'YELLOW' },
          ],
        },
        entries: { create: [a, b].map((userId) => ({ userId, amountMinor: 0 })) },
      },
    });
    fixtureIds.push(match.id);
    return { id: match.id, a, b };
  }

  function coldRuntime() {
    return new LudoRuntimeService(
      prisma,
      redis,
      store,
      app.get(GameEntryService),
      settlement,
      history,
    );
  }

  async function loseMatchCache(matchId: string) {
    for await (const keys of redis
      .raw()
      .scanIterator({ MATCH: redis.key('runtime', 'ludo', matchId) + ':*' })) {
      const batch = Array.isArray(keys) ? keys : [keys];
      if (batch.length) await redis.raw().del(batch);
    }
  }

  type Command = LudoRuntimeCommand & { matchId: string };
  function start(matchId: string, playerId: string, expectedVersion: number): Command {
    return { matchId, playerId, expectedVersion, type: 'ROLL_FOR_START', commandId: randomUUID() };
  }

  async function connect(userId: string) {
    const token = app.get(JwtService).sign({ sub: userId }, { secret: key, expiresIn: '5m' });
    const socket = io((await app.getUrl()) + '/game', {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      auth: { token, features: ['ludo-rulesets'] },
    });
    sockets.add(socket);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No Socket.IO session ready')), 10_000);
      socket.once('session:ready', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('session:error', (error: unknown) => {
        clearTimeout(timer);
        reject(new Error(JSON.stringify(error)));
      });
      socket.once('connect_error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return socket;
  }

  it('rejects a changed player, type, version and payload before a second engine execution', async () => {
    const { id, a, b } = await fixture();
    const dice = jest
      .spyOn(CryptoDiceProvider.prototype, 'roll')
      .mockReturnValueOnce(6)
      .mockReturnValueOnce(1)
      .mockReturnValueOnce(6);
    const opening = start(id, a, 0);
    const first = await runtime.execute(opening);
    const second = await runtime.execute(start(id, b, first.version));
    expect(second.state.game.currentPlayerId).toBe(a);

    await redis.raw().del(store.commandKey(id, opening.commandId));
    const { expectedVersion, ...context } = opening;
    const retry = await runtime.execute({ expectedVersion, ...context });
    expect(retry).toMatchObject({ duplicate: true, version: first.version, events: [] });
    expect(retry.state.game.version).toBe(second.version);
    await expect(
      runtime.execute({ ...opening, playerId: b, expectedVersion: second.version }),
    ).rejects.toThrow('COMMAND_ID_REUSE');
    await expect(
      runtime.execute({ ...opening, type: 'ROLL_DICE', expectedVersion: second.version }),
    ).rejects.toThrow('COMMAND_ID_REUSE');
    await expect(runtime.execute({ ...opening, expectedVersion: second.version })).rejects.toThrow(
      'COMMAND_ID_REUSE',
    );
    expect(dice).toHaveBeenCalledTimes(2);
    expect(
      (await prisma.matchCheckpoint.findUniqueOrThrow({ where: { matchId: id } })).version,
    ).toBe(second.version);
    expect(
      await prisma.matchEvent.count({ where: { matchId: id, commandId: opening.commandId } }),
    ).toBe(first.events.length);

    const roll = await runtime.execute({
      matchId: id,
      playerId: a,
      expectedVersion: second.version,
      type: 'ROLL_DICE',
      commandId: randomUUID(),
    });
    const [tokenId, otherToken] = roll.state.game.legalTokenIds;
    const move: Command = {
      matchId: id,
      playerId: a,
      expectedVersion: roll.version,
      type: 'MOVE_TOKEN',
      commandId: randomUUID(),
      tokenId,
    };
    const accepted = await runtime.execute(move);
    await redis.raw().del(store.commandKey(id, move.commandId));
    await expect(runtime.execute({ ...move, tokenId: otherToken })).rejects.toThrow(
      'COMMAND_ID_REUSE',
    );
    expect((await runtime.getSnapshot(id, a)).game.version).toBe(accepted.version);
    expect(dice).toHaveBeenCalledTimes(3);
  });

  it('lets only one concurrent command roll and restores the exact result after a cold restart', async () => {
    const { id, a, b } = await fixture();
    const dice = jest.spyOn(CryptoDiceProvider.prototype, 'roll').mockReturnValue(4);
    const command = start(id, a, 0);
    const otherWorker = coldRuntime();
    const [original, duplicate] = await Promise.all([
      runtime.execute(command),
      otherWorker.execute(command),
    ]);
    expect([original.duplicate, duplicate.duplicate].sort()).toEqual([false, true]);
    await expect(otherWorker.execute(start(id, b, 0))).rejects.toThrow('MATCH_VERSION_CONFLICT');
    expect(dice).toHaveBeenCalledTimes(1);

    await loseMatchCache(id);
    const restarted = coldRuntime();
    expect((await restarted.getSnapshot(id, b)).startingRoll.rolls[a]).toBe(4);
    expect(await restarted.execute(command)).toMatchObject({
      duplicate: true,
      version: 1,
      events: [],
    });
    expect(dice).toHaveBeenCalledTimes(1);

    // A new Socket.IO connection receives the same durable state after cache loss.
    const socket = await connect(a);
    const joined: unknown = await socket.timeout(5000).emitWithAck('match:join', { matchId: id });
    expect(joined).toMatchObject({ ok: true, state: { startingRoll: { rolls: { [a]: 4 } } } });
    socket.disconnect();
    await loseMatchCache(id);
    const reconnected = await connect(a);
    const resynced: unknown = await reconnected
      .timeout(5000)
      .emitWithAck('match:join', { matchId: id });
    expect(resynced).toMatchObject({
      ok: true,
      version: 1,
      state: { startingRoll: { rolls: { [a]: 4 } } },
    });
    expect(
      await prisma.matchEvent.count({ where: { matchId: id, commandId: command.commandId } }),
    ).toBe(1);
  });

  it('rejects stale Redis state before a draw even when this worker verified that version earlier', async () => {
    const { id, a, b } = await fixture();
    const dice = jest.spyOn(CryptoDiceProvider.prototype, 'roll').mockReturnValue(3);
    const initial = await runtime.getSnapshot(id, a);
    const otherWorker = coldRuntime();
    await otherWorker.execute(start(id, a, 0));
    await redis.raw().set(store.snapshotKey(id), JSON.stringify(initial));
    await expect(runtime.execute(start(id, b, 0))).rejects.toThrow('MATCH_VERSION_CONFLICT');
    expect(dice).toHaveBeenCalledTimes(1);
    expect((await runtime.getSnapshot(id, b)).startingRoll.rolls[a]).toBe(3);
  });

  it('verifies old cache receipts against history and fails closed when an old binding is unavailable', async () => {
    const { id, a } = await fixture();
    const dice = jest.spyOn(CryptoDiceProvider.prototype, 'roll').mockReturnValue(3);
    const command = start(id, a, 0);
    await runtime.execute(command);
    await prisma.matchEvent.updateMany({
      where: { matchId: id, commandId: command.commandId },
      data: { commandFingerprint: null },
    });
    const cacheKey = store.commandKey(id, command.commandId);
    await redis.raw().set(
      cacheKey,
      JSON.stringify({
        fingerprint: JSON.stringify(command),
        resultingVersion: 1,
      }),
    );
    expect(await runtime.execute(command)).toMatchObject({ duplicate: true, version: 1 });
    await expect(runtime.execute({ ...command, expectedVersion: 1 })).rejects.toThrow(
      'COMMAND_ID_REUSE',
    );
    await redis.raw().del(cacheKey);
    await expect(runtime.execute(command)).rejects.toThrow('MATCH_VERSION_CONFLICT');
    expect(dice).toHaveBeenCalledTimes(1);
  });

  it('rolls back the checkpoint when PostgreSQL refuses events, then recovers the staged die', async () => {
    const { id, a, b } = await fixture();
    const dice = jest.spyOn(CryptoDiceProvider.prototype, 'roll').mockReturnValue(5);
    const command = start(id, a, 0);
    await runtime.getSnapshot(id, a);
    await prisma.$executeRawUnsafe(
      "CREATE OR REPLACE FUNCTION ludo_test_fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'integration test event insert failure'; END $$",
    );
    await prisma.$executeRawUnsafe(
      'CREATE TRIGGER ludo_test_event_failure BEFORE INSERT ON "MatchEvent" FOR EACH ROW EXECUTE FUNCTION ludo_test_fail_insert()',
    );
    try {
      await expect(runtime.execute(command)).rejects.toMatchObject({
        response: { code: 'MATCH_SAVE_PENDING' },
      });
      expect((await runtime.getStoredSnapshot(id))?.game.version).toBe(0);
      expect(
        (await prisma.matchCheckpoint.findUniqueOrThrow({ where: { matchId: id } })).version,
      ).toBe(0);
      expect(await prisma.matchEvent.count({ where: { matchId: id } })).toBe(0);
      expect(await store.getPending(id)).toHaveLength(1);
      expect(await store.getCommand(id, command.commandId)).toBeNull();
      await expect(runtime.getSnapshot(id, b)).rejects.toMatchObject({
        response: { code: 'MATCH_SAVE_PENDING' },
      });
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER ludo_test_event_failure ON "MatchEvent"');
      await prisma.$executeRawUnsafe('DROP FUNCTION ludo_test_fail_insert()');
    }
    await redis.raw().del([store.commandKey(id, command.commandId), store.snapshotKey(id)]);
    const restarted = coldRuntime();
    const published = jest.fn();
    restarted.onRecovered(published);
    expect((await restarted.getSnapshot(id, b)).startingRoll.rolls[a]).toBe(5);
    expect(await restarted.execute(command)).toMatchObject({ duplicate: true, version: 1 });
    expect(await store.getPending(id)).toEqual([]);
    expect(dice).toHaveBeenCalledTimes(1);
    expect(published).toHaveBeenCalledTimes(1);
    const replay = await history.replay(id, { id: a, role: UserRole.PLAYER });
    expect(replay.events).toHaveLength(1);
    expect(replay.events[0]).toMatchObject({ type: 'STARTING_ROLL', payload: { diceValue: 5 } });
    expect(replay.events[0]).not.toHaveProperty('commandFingerprint');
  });

  it('rejects a conflicting durable binding atomically even if a stale attempt reaches persistence', async () => {
    const { id, a } = await fixture();
    const command = start(id, a, 0);
    const result = await runtime.execute(command);
    await expect(
      history.persistExecution({
        matchId: id,
        commandId: command.commandId,
        previousVersion: result.version,
        fingerprint: 'another-context',
        state: { game: { version: result.version + 1 } },
        events: [{ version: result.version + 1, type: 'STARTING_ROLL' }],
      }),
    ).rejects.toThrow('STALE_RUNTIME_STATE');
    expect(
      (await prisma.matchCheckpoint.findUniqueOrThrow({ where: { matchId: id } })).version,
    ).toBe(result.version);
    expect(
      await prisma.matchEvent.count({ where: { matchId: id, commandId: command.commandId } }),
    ).toBe(1);
  });

  it('settles once from PostgreSQL after losing Redis between durable commit and ACK', async () => {
    const { id, a, b } = await fixture();
    const command: Command = {
      matchId: id,
      playerId: b,
      expectedVersion: 0,
      type: 'RESIGN',
      commandId: randomUUID(),
    };
    jest
      .spyOn(store, 'finishPending')
      .mockRejectedValueOnce(new Error('Redis vanished after commit'));
    await expect(runtime.execute(command)).rejects.toMatchObject({
      response: { code: 'MATCH_SAVE_PENDING' },
    });
    await loseMatchCache(id);
    await redis.raw().sRem(store.postCommitRetryKey(), id);
    expect((await prisma.match.findUniqueOrThrow({ where: { id } })).status).toBe('FINISHING');
    await settlement.reconcilePending();
    await settlement.reconcilePending();
    expect(await prisma.matchSettlement.count({ where: { matchId: id } })).toBe(1);
    const restarted = coldRuntime();
    expect(await restarted.execute(command)).toMatchObject({
      duplicate: true,
      version: 1,
      events: [],
    });
    expect((await restarted.getSnapshot(id, a)).game.winnerOrder[0]).toBe(a);
  });

  describe('FIRST_ENTRY_V1: the entry roll and its counter are one durable fact', () => {
    /** A FIRST_ENTRY_V1 match past its starting rolls: [a] to roll, nobody has missed. */
    async function playing() {
      const { id, a, b } = await fixture('FIRST_ENTRY_V1');
      jest
        .spyOn(CryptoDiceProvider.prototype, 'roll')
        .mockReturnValueOnce(6)
        .mockReturnValueOnce(1);
      await runtime.execute(start(id, a, 0));
      const { version } = await runtime.execute(start(id, b, 1));
      const entry = jest.spyOn(CryptoDiceProvider.prototype, 'rollEntry');
      const roll: Command = {
        matchId: id,
        playerId: a,
        expectedVersion: version,
        type: 'ROLL_DICE',
        commandId: randomUUID(),
      };
      return { id, a, b, entry, roll };
    }
    const checkpoint = (matchId: string) =>
      prisma.matchCheckpoint.findUniqueOrThrow({ where: { matchId } });

    it('concurrent and repeated commands, cache loss and a reconnect: one roll, one miss', async () => {
      const { id, a, b, entry, roll } = await playing();
      entry.mockReturnValue(4);
      const other = coldRuntime();
      const results = await Promise.all([
        runtime.execute(roll),
        other.execute(roll),
        runtime.execute(roll),
      ]);
      expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
      await loseMatchCache(id); // Redis restarted empty
      const restarted = coldRuntime();
      expect(await restarted.execute(roll)).toMatchObject({ duplicate: true, events: [] });
      await expect(
        restarted.execute({ ...roll, expectedVersion: roll.expectedVersion + 1 }),
      ).rejects.toThrow('COMMAND_ID_REUSE');

      const socket = await connect(b);
      expect(await socket.timeout(5000).emitWithAck('match:join', { matchId: id })).toMatchObject({
        ok: true,
        state: {
          game: {
            currentPlayerId: b,
            turnRules: { ruleset: 'FIRST_ENTRY_V1' },
            entryMisses: { [a]: 1, [b]: 0 },
          },
        },
      });
      expect(entry.mock.calls).toEqual([[100]]);
      expect((await checkpoint(id)).state).toMatchObject({ game: { entryMisses: { [a]: 1 } } });
      const replay = await history.replay(id, { id: a, role: UserRole.PLAYER });
      const rolls = replay.events.filter((event) => event.type === 'DICE_ROLLED');
      expect(rolls).toHaveLength(1);
      expect(rolls[0]).toMatchObject({ payload: { diceValue: 4, sixTickets: 100 } });
    });

    it('a refused save keeps the staged face and counts the miss once after recovery', async () => {
      const { id, a, b, entry, roll } = await playing();
      entry.mockReturnValue(5);
      jest
        .spyOn(history, 'persistExecution')
        .mockRejectedValueOnce(new Error('PostgreSQL is away'));
      await expect(runtime.execute(roll)).rejects.toMatchObject({
        response: { code: 'MATCH_SAVE_PENDING' },
      });
      expect((await checkpoint(id)).state).toMatchObject({ game: { entryMisses: { [a]: 0 } } });

      const restarted = coldRuntime();
      const state = await restarted.getSnapshot(id, b);
      expect(state.game.entryMisses).toEqual({ [a]: 1, [b]: 0 });
      expect(await restarted.execute(roll)).toMatchObject({ duplicate: true });
      expect(entry).toHaveBeenCalledTimes(1);
      expect(await store.getPending(id)).toEqual([]);
    });

    it('the first token out ends the protection durably', async () => {
      const { id, a, b, entry, roll } = await playing();
      entry.mockReturnValue(6);
      const six = await runtime.execute(roll);
      const move: Command = {
        ...roll,
        type: 'MOVE_TOKEN',
        commandId: randomUUID(),
        expectedVersion: six.version,
        tokenId: six.state.game.legalTokenIds[0],
      };
      await runtime.execute(move);
      await loseMatchCache(id);
      const restarted = coldRuntime();
      expect((await restarted.getSnapshot(id, a)).game.entryMisses).toEqual({ [b]: 0 });
      const uniform = jest.spyOn(CryptoDiceProvider.prototype, 'roll').mockReturnValueOnce(2);
      const before = uniform.mock.calls.length;
      const next = await restarted.execute({
        ...roll,
        commandId: randomUUID(),
        expectedVersion: six.version + 1,
      });
      expect(next.events[0]).not.toHaveProperty('sixTickets');
      expect(uniform.mock.calls.length - before).toBe(1);
      expect(entry).toHaveBeenCalledTimes(1);
    });

    it('a FIRST_ENTRY_V1 row with a stake never starts', async () => {
      const { id, a } = await fixture('FIRST_ENTRY_V1');
      await prisma.match.update({ where: { id }, data: { stakeAmountMinor: 100 } });
      await expect(runtime.getSnapshot(id, a)).rejects.toMatchObject({
        response: { code: 'LUDO_RULESET_NOT_ALLOWED' },
      });
      expect(await prisma.matchCheckpoint.count({ where: { matchId: id } })).toBe(0);
    });
  });
});
