import { OPPOSITE_COLOR } from '../games/ludo/domain/ludo.colors';
import { LudoColor } from '../games/ludo/domain/ludo.types';
import { normalizeEthiopianPhone } from '../common/utils/phone.util';
import { UserStatus } from '../generated/prisma/enums';
import { createTestRedis } from '../test-utils/redis-test.util';
import { PRACTICE_BOTS } from './practice.constants';
import { PracticeService } from './practice.service';

const cmd = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`;

async function harness(env?: Record<string, unknown>) {
  const ctx = await createTestRedis();
  let committed: any = null;
  const created: any[] = [];
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'human' ? { status: UserStatus.ACTIVE, isBot: false } : null,
      ),
      // One bot account per level.
      findMany: jest.fn(async ({ where }: any) =>
        (['EASY', 'NORMAL', 'HARD'] as const)
          .map((level) => ({
            id: `bot-${level.toLowerCase()}`,
            isBot: true,
            phoneNumber: normalizeEthiopianPhone(PRACTICE_BOTS[level].phone),
          }))
          .filter((bot) => (where.phoneNumber.in as string[]).includes(bot.phoneNumber)),
      ),
    },
    matchParticipant: { findFirst: jest.fn(async () => committed) },
    gameMode: { findFirst: jest.fn(async () => ({ id: 'mode-10', gameId: 'ludo' })) },
    match: {
      create: jest.fn(async ({ data }: any) => {
        created.push(data);
        return { id: `pm-${created.length}`, sessionCode: data.sessionCode };
      }),
    },
  };
  const timeouts = { markJoined: jest.fn(async () => undefined) }; // MatchJoinTracker
  let seatedAt: any = null;
  const tables = {
    mine: jest.fn(async () => seatedAt),
    createPractice: jest.fn(async (userId: string, botIds: string[]) => ({
      id: 'practice-table',
      practice: true,
      starterId: userId,
      queue: botIds,
    })),
  };
  const service = new PracticeService(
    prisma as any,
    ctx.redis,
    timeouts as any,
    env && ({ get: (key: string) => env[key] } as any),
    tables as any,
  );
  return {
    ...ctx,
    service,
    created,
    timeouts,
    tables,
    prisma,
    setCommitted: (v: any) => (committed = v),
    setSeatedAt: (v: any) => (seatedAt = v),
  };
}

describe('PracticeService', () => {
  let h: Awaited<ReturnType<typeof harness>>;
  beforeEach(async () => {
    h = await harness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('creates a free READY match against the level bot and marks the bot as joined', async () => {
    const result = await h.service.start('human', 'HARD', cmd(1));
    const data = h.created[0];
    expect(result).toMatchObject({ matchId: 'pm-1', level: 'HARD', resumed: false });
    expect(data).toMatchObject({
      status: 'READY',
      stakeAmountMinor: 0n,
      source: 'PRACTICE',
      rulesVersion: 'LUDO_CLASSIC_V3',
    });
    expect(data.participants.create).toEqual([
      { userId: 'human', seat: 0, color: expect.any(String) },
      { userId: 'bot-hard', seat: 1, color: expect.any(String) },
    ]);
    // Random colours, opposite corners (1v1).
    const [me, bot] = data.participants.create.map((p: any) => p.color);
    expect(OPPOSITE_COLOR[me as LudoColor]).toBe(bot);
    expect(data.entries.create.every((e: any) => e.amountMinor === 0n)).toBe(true);
    expect(h.timeouts.markJoined).toHaveBeenCalledWith('pm-1', 'bot-hard');
  });

  it('a 4-player Ludo practice seats one bot of every level, the chosen one first', async () => {
    await h.service.start('human', 'EASY', cmd(5), 4, 'LUDO', undefined, 4);
    expect(h.created[0].participants.create).toEqual([
      { userId: 'human', seat: 0, color: expect.any(String) },
      { userId: 'bot-easy', seat: 1, color: expect.any(String) },
      { userId: 'bot-hard', seat: 2, color: expect.any(String) },
      { userId: 'bot-normal', seat: 3, color: expect.any(String) },
    ]);
    expect(new Set(h.created[0].participants.create.map((p: any) => p.color)).size).toBe(4);
    expect(h.created[0].entries.create).toHaveLength(4);
    expect(h.timeouts.markJoined).toHaveBeenCalledTimes(3);
  });

  it('keeps the colour I chose; the bot takes the corner across', async () => {
    await h.service.start('human', 'EASY', cmd(7), 4, 'LUDO', undefined, 2, 'GREEN');
    expect(h.created[0].participants.create.map((p: any) => p.color)).toEqual(['GREEN', 'BLUE']);
  });

  it('Karta 1v1: a free Karta Lat Lat match against the level bot', async () => {
    h.prisma.gameMode.findFirst.mockResolvedValueOnce({
      id: 'karta-10',
      gameId: 'karta',
      rulesVersion: 'KARTA_LATLAT_V1',
    } as any);
    const result = await h.service.start('human', 'NORMAL', cmd(8), 4, 'KARTA');
    expect(result).toMatchObject({ matchId: 'pm-1', gameCode: 'KARTA' });
    expect(h.created[0]).toMatchObject({ rulesVersion: 'KARTA_LATLAT_V1', stakeAmountMinor: 0n });
    expect(h.created[0].participants.create).toEqual([
      { userId: 'human', seat: 0, color: undefined },
      { userId: 'bot-normal', seat: 1, color: undefined },
    ]);
    expect(h.timeouts.markJoined).toHaveBeenCalledWith('pm-1', 'bot-normal');
  });

  it('Karta 3–4 players: a practice table with bots in line (no match yet)', async () => {
    const result = await h.service.start('human', 'EASY', cmd(9), 4, 'KARTA', undefined, 4);
    expect(result).toMatchObject({ matchId: null, tableId: 'practice-table', gameCode: 'KARTA' });
    expect(h.tables.createPractice).toHaveBeenCalledWith('human', [
      'bot-easy',
      'bot-hard',
      'bot-normal',
    ]);
    expect(h.created).toHaveLength(0);
  });

  it('back to my practice table; a real table must be left first', async () => {
    h.setSeatedAt({ id: 'pt', practice: true });
    expect(await h.service.start('human', 'EASY', cmd(10), 4, 'KARTA', undefined, 3)).toMatchObject(
      { tableId: 'pt', resumed: true },
    );
    h.setSeatedAt({ id: 'real', practice: false });
    await expect(h.service.start('human', 'EASY', cmd(11), 4, 'LUDO')).rejects.toMatchObject({
      response: { code: 'TABLE_ALREADY_SEATED' },
    });
  });

  it('only Ludo and Karta can be practised with more players', async () => {
    await expect(
      h.service.start('human', 'HARD', cmd(6), 4, 'DAMA', undefined, 3),
    ).rejects.toMatchObject({ response: { code: 'PRACTICE_PLAYERS_NOT_SUPPORTED' } });
  });

  it('a retried command returns the same match', async () => {
    const first = await h.service.start('human', 'HARD', cmd(2));
    const again = await h.service.start('human', 'HARD', cmd(2));
    expect(again.matchId).toBe(first.matchId);
    expect(h.created).toHaveLength(1);
  });

  it('resumes an unfinished practice game instead of starting another', async () => {
    h.setCommitted({
      match: {
        id: 'old-practice',
        sessionCode: 'LD-OLD',
        source: 'PRACTICE',
        game: { code: 'LUDO' },
      },
    });
    expect(await h.service.start('human', 'HARD', cmd(3))).toMatchObject({
      matchId: 'old-practice',
      resumed: true,
    });
    expect(h.created).toHaveLength(0);
  });

  describe('the FIRST_ENTRY_V1 experiment', () => {
    const start = (service: PracticeService, game: 'LUDO' | 'DAMA', ruleset?: 'FIRST_ENTRY_V1') =>
      service.start('human', 'EASY', cmd(20), 4, game, undefined, 2, undefined, ruleset);

    it('needs both the server switch and the request; then it is a zero-stake practice match', async () => {
      const on = await harness({ LUDO_FIRST_ENTRY_PRACTICE: true });
      try {
        await start(on.service, 'LUDO', 'FIRST_ENTRY_V1');
        expect(on.created[0]).toMatchObject({
          ruleset: 'FIRST_ENTRY_V1',
          source: 'PRACTICE',
          stakeAmountMinor: 0n,
        });
      } finally {
        await on.cleanup();
      }
    });

    it('switch on, not asked for: the live rules', async () => {
      const on = await harness({ LUDO_FIRST_ENTRY_PRACTICE: true });
      try {
        await start(on.service, 'LUDO');
        expect(on.created[0].ruleset).toBe('LEGACY');
      } finally {
        await on.cleanup();
      }
    });

    it('asked for while the switch is off (or for another game): refused, no match', async () => {
      const on = await harness({ LUDO_FIRST_ENTRY_PRACTICE: true });
      const off = await harness({ LUDO_FIRST_ENTRY_PRACTICE: false });
      try {
        for (const attempt of [
          start(h.service, 'LUDO', 'FIRST_ENTRY_V1'),
          start(off.service, 'LUDO', 'FIRST_ENTRY_V1'),
          start(on.service, 'DAMA', 'FIRST_ENTRY_V1'),
        ]) {
          await expect(attempt).rejects.toMatchObject({
            response: { code: 'LUDO_RULESET_NOT_AVAILABLE' },
          });
        }
        expect([...h.created, ...off.created, ...on.created]).toHaveLength(0);
      } finally {
        await on.cleanup();
        await off.cleanup();
      }
    });
  });

  it('refuses while a paid match is in progress', async () => {
    h.setCommitted({ match: { id: 'paid', sessionCode: 'LD-PAID', source: 'CHALLENGE' } });
    await expect(h.service.start('human', 'HARD', cmd(4))).rejects.toMatchObject({
      response: { code: 'LOBBY_ACTIVE_MATCH' },
    });
  });
});
