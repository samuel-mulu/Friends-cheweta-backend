import { normalizeEthiopianPhone } from '../common/utils/phone.util';
import { GameEntryService } from '../game-entry/game-entry.service';
import { KARTA_TABLE_V1, KARTA_V1, KartaMatchRuntimeState, createKartaMatch } from '../games/karta';
import { MatchStatus } from '../generated/prisma/enums';
import { KartaRuntimeRepository, KartaRuntimeService } from '../realtime/karta/karta.game';
import { createTestRedis } from '../test-utils/redis-test.util';
import {
  KartaBotDriverService,
  botShufflesRound,
  decideKartaBotAction,
} from './karta-bot-driver.service';
import { PRACTICE_BOTS } from './practice.constants';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('decideKartaBotAction', () => {
  const bots = new Map([['bot', 'HARD' as const]]);
  const state = (starter: string): KartaMatchRuntimeState =>
    createKartaMatch('m1', ['human', 'bot'], starter, () => 'seed');

  it('the bot chooses a rank when it must call', () => {
    // The human deals, so the bot is the chooser.
    expect(decideKartaBotAction(state('human'), bots, () => '7')).toEqual({
      playerId: 'bot',
      type: 'CALL',
      rank: '7',
    });
  });

  it("does nothing on the person's turn, and turns the cards when it deals", () => {
    const dealing = state('bot'); // the human calls first
    dealing.game.shuffles = 1; // already shuffled this round
    expect(decideKartaBotAction(dealing, bots)).toBeNull();
    dealing.game.roundPhase = 'FLIPPING';
    dealing.game.currentPlayerId = 'bot';
    expect(decideKartaBotAction(dealing, bots)).toEqual({ playerId: 'bot', type: 'FLIP' });
  });

  it('a bot dealer shuffles at most once, in about half the rounds, while the person picks', () => {
    const rounds = Array.from({ length: 40 }, (_, i) => i + 1);
    const shuffling = rounds.filter((round) => botShufflesRound('m1', round));
    expect(shuffling.length).toBeGreaterThan(8);
    expect(shuffling.length).toBeLessThan(32);
    // The same answer every time it is asked.
    expect(rounds.filter((round) => botShufflesRound('m1', round))).toEqual(shuffling);

    const dealing = state('bot');
    dealing.game.round = shuffling[0];
    expect(decideKartaBotAction(dealing, bots)).toEqual({ playerId: 'bot', type: 'SHUFFLE' });
    dealing.game.shuffles = 1;
    expect(decideKartaBotAction(dealing, bots)).toBeNull();

    const quiet = state('bot');
    quiet.game.round = rounds.find((round) => !botShufflesRound('m1', round))!;
    expect(decideKartaBotAction(quiet, bots)).toBeNull();
  });

  it('does nothing once the match is over', () => {
    const over = state('human');
    over.game.phase = 'FINISHED';
    expect(decideKartaBotAction(over, bots)).toBeNull();
  });
});

describe('KartaBotDriverService (practice, real Redis runtime)', () => {
  async function play(rulesVersion: string, participants: string[], bots: string[]) {
    const { redis, cleanup } = await createTestRedis();
    const saved = KartaBotDriverService.delays;
    KartaBotDriverService.delays = { CALL: 0, CALL_FOR_PERSON: 0, FLIP: 0, SHUFFLE: 0 };
    const match = {
      id: 'km1',
      status: MatchStatus.READY as MatchStatus,
      entrySecuredAt: new Date(),
      rulesVersion,
      tokensToWin: 4,
      game: { code: 'KARTA' },
      participants: participants.map((userId, seat) => ({ userId, seat })),
    };
    const levels = ['HARD', 'EASY', 'NORMAL'] as const;
    const prisma = {
      match: {
        findUnique: jest.fn(async () => ({ ...match })),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      matchParticipant: { findUnique: jest.fn(async () => ({ id: 'p' })) },
      user: {
        findMany: jest.fn(async () =>
          participants.map((id) => ({
            id,
            isBot: bots.includes(id),
            phoneNumber: bots.includes(id)
              ? normalizeEthiopianPhone(PRACTICE_BOTS[levels[bots.indexOf(id)]].phone)
              : '+251922000001',
          })),
        ),
      },
    };
    const history = {
      persistExecution: jest.fn(async () => true),
      saveInitialCheckpoint: jest.fn(async (_matchId: string, state: unknown) => state),
      getCheckpoint: jest.fn(async () => null),
      getCheckpointVersion: jest.fn(async (): Promise<number | null> => null),
      getCommandAdmission: jest.fn(async () => ({ checkpointMatches: true, command: null })),
    };
    const runtime = new KartaRuntimeService(
      prisma as any,
      redis,
      new KartaRuntimeRepository(redis, { get: () => 3600 } as any),
      new GameEntryService(prisma as any, {} as any),
      { settleMatchResult: jest.fn(async () => undefined) } as any,
      history as any,
    );
    const published: string[] = [];
    const driver = new KartaBotDriverService(
      prisma as any,
      runtime,
      { publishTurnGame: (r: any) => published.push(...r.events.map((e: any) => e.type)) } as any,
      { afterCommand: jest.fn(async () => undefined) } as any,
    );
    driver.onModuleInit();
    return { redis, cleanup, runtime, driver, published, saved };
  }

  it('1v1 practice: the person and the bot play to the end through the runtime', async () => {
    const h = await play(KARTA_V1, ['human', 'bot'], ['bot']);
    try {
      await h.driver.consider(await h.runtime.getSnapshot('km1', 'human'));
      for (let step = 0; step < 2000; step += 1) {
        const { game } = (await h.runtime.getStoredSnapshot('km1'))!;
        if (game.phase === 'FINISHED') break;
        if (game.currentPlayerId !== 'human') {
          await sleep(2); // the bot's turn: the driver acts on its own
          continue;
        }
        const base = {
          matchId: 'km1',
          playerId: 'human',
          commandId: `h-${game.version}`,
          expectedVersion: game.version,
        };
        await h.runtime
          .execute(
            game.roundPhase === 'CALLING'
              ? { ...base, type: 'CALL', rank: 'K' }
              : { ...base, type: 'FLIP' },
          )
          .catch(() => sleep(2));
      }
      const final = (await h.runtime.getStoredSnapshot('km1'))!.game;
      expect(final.phase).toBe('FINISHED');
      expect(final.finishReason).toBe('SCORE');
      expect(Math.max(...Object.values(final.scores))).toBe(3);
      expect(h.published).toContain('RANK_CALLED');
    } finally {
      h.driver.onModuleDestroy();
      KartaBotDriverService.delays = h.saved;
      await h.cleanup();
    }
  }, 60_000);

  it('a table round between two bots (the person waits in line) plays out by itself', async () => {
    const h = await play(KARTA_TABLE_V1, ['bot', 'bot2'], ['bot', 'bot2']);
    try {
      // The bots' round starts when the runtime first loads it (the table does this).
      await h.driver.consider(await h.runtime.getSnapshot('km1', 'bot'));
      let game = (await h.runtime.getStoredSnapshot('km1'))!.game;
      for (let i = 0; i < 500 && game.phase !== 'FINISHED'; i += 1) {
        await sleep(5);
        game = (await h.runtime.getStoredSnapshot('km1'))!.game;
      }
      expect(game.phase).toBe('FINISHED');
      expect(game.winnerOrder).toHaveLength(2);
    } finally {
      h.driver.onModuleDestroy();
      KartaBotDriverService.delays = h.saved;
      await h.cleanup();
    }
  }, 60_000);
});
