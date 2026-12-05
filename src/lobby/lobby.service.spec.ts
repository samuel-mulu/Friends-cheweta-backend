import { UserStatus } from '../generated/prisma/enums';
import { createTestRedis } from '../test-utils/redis-test.util';
import { LobbyService } from './lobby.service';

const MODE = 'mode-1';

async function createHarness(gameCode?: string, config?: Record<string, unknown>) {
  const { redis, cleanup } = await createTestRedis();
  const committedUsers = new Set<string>();
  const balances = new Map<string, bigint>();
  const prisma = {
    gameMode: {
      findUnique: jest.fn(async () => ({
        id: MODE,
        code: 'LUDO_1V1',
        name: 'Ludo',
        stakeAmountMinor: 100n,
        enabled: true,
        game: { enabled: true, code: gameCode },
      })),
    },
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        (where.id.in as string[]).map((id) => ({
          id,
          fullName: `Player ${id}`,
          status: UserStatus.ACTIVE,
          wallet: { availableBalance: balances.get(id) ?? 1_000n },
        })),
      ),
    },
    matchParticipant: {
      findFirst: jest.fn(async ({ where }: any) => {
        const ids: string[] = typeof where.userId === 'string' ? [where.userId] : where.userId.in;
        const userId = ids.find((id) => committedUsers.has(id));
        return userId ? { userId } : null;
      }),
    },
  };
  return {
    service: new LobbyService(
      prisma as any,
      redis,
      undefined,
      config ? ({ get: (key: string) => config[key] } as any) : undefined,
    ),
    redis,
    committedUsers,
    balances,
    cleanup,
  };
}

describe('LobbyService (real Redis)', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('marks isSelf only for the viewer and keeps room broadcasts viewer-neutral', async () => {
    await h.service.join('A', MODE);
    const joinedB = await h.service.join('B', MODE);

    expect(joinedB.player.isSelf).toBeUndefined();
    const snapshotForA = await h.service.snapshot('A', MODE);
    expect(snapshotForA.players.find((p) => p.userId === 'A')?.isSelf).toBe(true);
    expect(snapshotForA.players.find((p) => p.userId === 'B')?.isSelf).toBeUndefined();
  });

  it('rejoining does not duplicate membership', async () => {
    await h.service.join('A', MODE);
    await h.service.join('A', MODE);
    const snapshot = await h.service.snapshot('A', MODE);
    expect(snapshot.players.filter((p) => p.userId === 'A')).toHaveLength(1);
  });

  it('drops players whose lobby context expired from the snapshot', async () => {
    await h.service.join('A', MODE);
    await h.service.join('B', MODE);
    await h.redis.raw().del(h.redis.key('lobby', 'user', 'B'));

    const snapshot = await h.service.snapshot('A', MODE);
    expect(snapshot.players.map((p) => p.userId)).toEqual(['A']);
    expect(await h.redis.raw().sIsMember(h.redis.key('lobby', MODE, 'online'), 'B')).toBeFalsy();
  });

  it('ready requires no committed match', async () => {
    await h.service.join('A', MODE);
    h.committedUsers.add('A');
    await expect(h.service.ready('A')).rejects.toMatchObject({
      response: { code: 'LOBBY_ACTIVE_MATCH' },
    });
  });

  it('ready requires enough balance for the stake', async () => {
    await h.service.join('A', MODE);
    h.balances.set('A', 50n);
    await expect(h.service.ready('A')).rejects.toMatchObject({
      response: { code: 'INSUFFICIENT_BALANCE_FOR_MATCH' },
    });
  });

  it('ready then unready round-trips state', async () => {
    await h.service.join('A', MODE);
    expect((await h.service.ready('A')).player.state).toBe('READY');
    expect((await h.service.unready('A')).player.state).toBe('ONLINE');
  });
});

describe('LobbyService: app compatibility for new Ludo rules (real Redis)', () => {
  const TRADITIONAL = {
    LUDO_RULESET: 'TRADITIONAL',
    LUDO_RULESET_SINCE: new Date('2026-01-01T00:00:00Z'),
  };

  it('under TRADITIONAL, a paid Ludo match needs every player on an app that shows the rules', async () => {
    const h = await createHarness('LUDO', TRADITIONAL);
    try {
      await h.service.recordClient('A', ['ludo-rulesets']);
      await h.service.recordClient('B', []); // an older app: no features
      await expect(h.service.assertCanPlay(['A', 'B'], MODE)).rejects.toMatchObject({
        response: { code: 'APP_UPDATE_REQUIRED' },
      });
      await expect(h.service.assertCanPlay(['C'], MODE)).rejects.toMatchObject({
        response: { code: 'APP_UPDATE_REQUIRED' }, // never connected with features
      });
      await h.service.recordClient('B', ['ludo-rulesets']);
      await expect(h.service.assertCanPlay(['A', 'B'], MODE)).resolves.toBeDefined();
    } finally {
      await h.cleanup();
    }
  });

  it('LEGACY, and other games, never block older apps', async () => {
    for (const [code, config] of [
      ['LUDO', {}],
      ['DAMA', TRADITIONAL],
    ] as const) {
      const h = await createHarness(code, config);
      try {
        await h.service.recordClient('A', []);
        await expect(h.service.assertCanPlay(['A'], MODE)).resolves.toBeDefined();
      } finally {
        await h.cleanup();
      }
    }
  });
});
