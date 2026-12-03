import { OPPOSITE_COLOR } from '../games/ludo/domain/ludo.colors';
import { LudoColor } from '../games/ludo/domain/ludo.types';
import { normalizeEthiopianPhone } from '../common/utils/phone.util';
import { UserStatus } from '../generated/prisma/enums';
import { createTestRedis } from '../test-utils/redis-test.util';
import { PRACTICE_BOTS } from './practice.constants';
import { PracticeService } from './practice.service';

const cmd = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`;

async function harness() {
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
  const service = new PracticeService(prisma as any, ctx.redis, timeouts as any);
  return { ...ctx, service, created, timeouts, setCommitted: (v: any) => (committed = v) };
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

  it('only Ludo can be practised with more players', async () => {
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

  it('refuses while a paid match is in progress', async () => {
    h.setCommitted({ match: { id: 'paid', sessionCode: 'LD-PAID', source: 'CHALLENGE' } });
    await expect(h.service.start('human', 'HARD', cmd(4))).rejects.toMatchObject({
      response: { code: 'LOBBY_ACTIVE_MATCH' },
    });
  });
});
