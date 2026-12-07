import { normalizeEthiopianPhone } from '../common/utils/phone.util';
import { GameEntryService } from '../game-entry/game-entry.service';
import { LudoMatchPhase, LudoTurnPhase, createInitialLudoState } from '../games/ludo/domain';
import { LudoEngine } from '../games/ludo/engine';
import { LudoMatchRuntimeState } from '../games/ludo/runtime';
import { MatchStatus } from '../generated/prisma/enums';
import { LudoRuntimeRepository, LudoRuntimeService } from '../realtime/ludo/ludo-runtime.service';
import { createTestRedis } from '../test-utils/redis-test.util';
import { BotDriverService, decideBotAction } from './bot-driver.service';
import { PRACTICE_BOTS } from './practice.constants';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function runtimeState(overrides: (s: LudoMatchRuntimeState) => void): LudoMatchRuntimeState {
  const game = createInitialLudoState('m1', ['human', 'bot'], 'LUDO_CLASSIC_V3');
  const state: LudoMatchRuntimeState = {
    game,
    startingRoll: { round: 1, candidatePlayerIds: ['human', 'bot'], rolls: {} },
    resignedPlayerIds: [],
  };
  overrides(state);
  return state;
}

describe('decideBotAction', () => {
  const bots = new Map([['bot', 'HARD' as const]]);

  it('rolls for start when the bot has not rolled yet', () => {
    expect(
      decideBotAction(
        runtimeState(() => undefined),
        bots,
      ),
    ).toEqual({ playerId: 'bot', type: 'ROLL_FOR_START' });
  });

  it("does nothing on the person's turn", () => {
    const state = runtimeState((s) => {
      s.game.phase = LudoMatchPhase.PLAYING;
      s.game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
      s.game.currentPlayerId = 'human';
    });
    expect(decideBotAction(state, bots)).toBeNull();
  });

  it('rolls on its turn and picks a legal token when it must move', () => {
    const state = runtimeState((s) => {
      s.game.phase = LudoMatchPhase.PLAYING;
      s.game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
      s.game.currentPlayerId = 'bot';
    });
    expect(decideBotAction(state, bots)).toEqual({ playerId: 'bot', type: 'ROLL_DICE' });

    state.game.turnPhase = LudoTurnPhase.WAITING_FOR_MOVE;
    state.game.diceValue = 6;
    const action = decideBotAction(state, bots);
    expect(action?.type).toBe('MOVE_TOKEN');
    expect(new LudoEngine().getLegalTokenIds(state.game, 'bot', 6)).toContain(action?.tokenId);
  });

  describe('when no person is left in the game', () => {
    const twoBots = new Map([
      ['bot', 'HARD' as const],
      ['bot2', 'EASY' as const],
    ]);
    const threePlayers = (overrides: (s: LudoMatchRuntimeState) => void) => {
      const game = createInitialLudoState('m1', ['human', 'bot', 'bot2'], 'LUDO_CLASSIC_V3');
      const state: LudoMatchRuntimeState = {
        game,
        startingRoll: { round: 1, candidatePlayerIds: ['human', 'bot', 'bot2'], rolls: {} },
        resignedPlayerIds: [],
      };
      overrides(state);
      return state;
    };

    it('a bot resigns instead of playing on after the person resigned', () => {
      const state = threePlayers((s) => {
        s.game.phase = LudoMatchPhase.PLAYING;
        s.game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
        s.game.currentPlayerId = 'bot';
        s.resignedPlayerIds = ['human'];
      });
      expect(decideBotAction(state, twoBots)).toEqual({ playerId: 'bot2', type: 'RESIGN' });
    });

    it('also during the starting roll, and after the person finished', () => {
      expect(
        decideBotAction(
          threePlayers((s) => (s.resignedPlayerIds = ['human'])),
          twoBots,
        ),
      ).toEqual({ playerId: 'bot2', type: 'RESIGN' });
      const finished = threePlayers((s) => {
        s.game.phase = LudoMatchPhase.PLAYING;
        s.game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
        s.game.currentPlayerId = 'bot';
        s.game.winnerOrder = ['human'];
      });
      expect(decideBotAction(finished, twoBots)?.type).toBe('RESIGN');
    });

    it('plays normally while the person is still in', () => {
      const state = threePlayers((s) => {
        s.game.phase = LudoMatchPhase.PLAYING;
        s.game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
        s.game.currentPlayerId = 'bot';
        s.resignedPlayerIds = ['bot2'];
      });
      expect(decideBotAction(state, twoBots)).toEqual({ playerId: 'bot', type: 'ROLL_DICE' });
    });

    it('does nothing once the match is finished', () => {
      const state = threePlayers((s) => {
        s.game.phase = LudoMatchPhase.FINISHED;
        s.resignedPlayerIds = ['human'];
      });
      expect(decideBotAction(state, twoBots)).toBeNull();
    });
  });
});

describe('BotDriverService (full practice game, real Redis runtime)', () => {
  it('plays the bot side through the authoritative runtime until the match finishes', async () => {
    const { redis, cleanup } = await createTestRedis();
    const savedDelays = BotDriverService.delays;
    BotDriverService.delays = { ROLL_FOR_START: 0, ROLL_DICE: 0, MOVE_TOKEN: 0, RESIGN: 0 };
    try {
      const match = {
        id: 'm1',
        status: MatchStatus.READY as MatchStatus,
        entrySecuredAt: new Date(),
        rulesVersion: 'LUDO_CLASSIC_V3',
        tokensToWin: 4,
        game: { code: 'LUDO' },
        participants: [
          { userId: 'human', seat: 0 },
          { userId: 'bot', seat: 1 },
        ],
      };
      const prisma = {
        match: {
          findUnique: jest.fn(async () => ({ ...match })),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
        matchParticipant: { findUnique: jest.fn(async () => ({ id: 'p' })) },
        user: {
          findMany: jest.fn(async () => [
            { id: 'human', isBot: false, phoneNumber: '+251922000001' },
            {
              id: 'bot',
              isBot: true,
              phoneNumber: normalizeEthiopianPhone(PRACTICE_BOTS.HARD.phone),
            },
          ]),
        },
      };
      const history = {
        persistExecution: jest.fn(async () => true),
        saveInitialCheckpoint: jest.fn(async (_matchId: string, state: unknown) => state),
        getCheckpoint: jest.fn(async () => null),
        getCheckpointVersion: jest.fn(async (): Promise<number | null> => null),
        getCommandAdmission: jest.fn(async () => ({
          checkpointMatches: true,
          command: null as { fingerprint: string; resultingVersion: number } | null,
        })),
      };
      const config = { get: () => 3600 };
      const runtime = new LudoRuntimeService(
        prisma as any,
        redis,
        new LudoRuntimeRepository(redis, config as any),
        new GameEntryService(prisma as any, {} as any),
        { settleMatchResult: jest.fn(async () => undefined) } as any,
        history as any,
      );
      const published: string[] = [];
      const driver = new BotDriverService(
        prisma as any,
        runtime,
        {
          publishTurnGame: (r: any) => published.push(...r.events.map((e: any) => e.type)),
        } as any,
        { afterCommand: jest.fn(async () => undefined) } as any,
      );
      driver.onModuleInit();

      // The person joins; the driver is kicked like the gateway does.
      await driver.consider(await runtime.getSnapshot('m1', 'human'));

      const engine = new LudoEngine();
      for (let step = 0; step < 4000; step += 1) {
        const state = (await runtime.getStoredSnapshot('m1'))!;
        const game = state.game;
        if (game.phase === LudoMatchPhase.FINISHED) break;
        const humanStartRoll =
          game.phase === LudoMatchPhase.PRE_GAME &&
          state.startingRoll.candidatePlayerIds.includes('human') &&
          state.startingRoll.rolls.human === undefined;
        const humanTurn = game.phase === LudoMatchPhase.PLAYING && game.currentPlayerId === 'human';
        const base = {
          matchId: 'm1',
          playerId: 'human',
          commandId: `h-${game.version}`,
          expectedVersion: game.version,
        };
        try {
          if (humanStartRoll) await runtime.execute({ ...base, type: 'ROLL_FOR_START' });
          else if (humanTurn && game.turnPhase === LudoTurnPhase.WAITING_FOR_ROLL)
            await runtime.execute({ ...base, type: 'ROLL_DICE' });
          else if (humanTurn && game.turnPhase === LudoTurnPhase.WAITING_FOR_MOVE) {
            const tokenId = engine.getLegalTokenIds(game, 'human', game.diceValue!)[0];
            await runtime.execute({ ...base, type: 'MOVE_TOKEN', tokenId });
          } else await sleep(2); // bot's turn: the driver acts on its own
        } catch {
          await sleep(2); // raced the bot; re-read state
        }
      }

      const final = (await runtime.getStoredSnapshot('m1'))!.game;
      expect(final.phase).toBe(LudoMatchPhase.FINISHED);
      expect(final.winnerOrder.sort()).toEqual(['bot', 'human']);
      expect(published).toContain('DICE_ROLLED'); // the bot really played
      driver.onModuleDestroy();
    } finally {
      BotDriverService.delays = savedDelays;
      await cleanup();
    }
  }, 60_000);

  it('3-player practice: when the person resigns, the match ends instead of the bots playing on', async () => {
    const { redis, cleanup } = await createTestRedis();
    const savedDelays = BotDriverService.delays;
    BotDriverService.delays = { ROLL_FOR_START: 0, ROLL_DICE: 0, MOVE_TOKEN: 0, RESIGN: 0 };
    try {
      const match = {
        id: 'm3',
        status: MatchStatus.READY as MatchStatus,
        entrySecuredAt: new Date(),
        rulesVersion: 'LUDO_CLASSIC_V3',
        tokensToWin: 4,
        game: { code: 'LUDO' },
        participants: [
          { userId: 'human', seat: 0 },
          { userId: 'bot', seat: 1 },
          { userId: 'bot2', seat: 2 },
        ],
      };
      const prisma = {
        match: {
          findUnique: jest.fn(async () => ({ ...match })),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
        matchParticipant: { findUnique: jest.fn(async () => ({ id: 'p' })) },
        user: {
          findMany: jest.fn(async () => [
            { id: 'human', isBot: false, phoneNumber: '+251922000001' },
            {
              id: 'bot',
              isBot: true,
              phoneNumber: normalizeEthiopianPhone(PRACTICE_BOTS.HARD.phone),
            },
            {
              id: 'bot2',
              isBot: true,
              phoneNumber: normalizeEthiopianPhone(PRACTICE_BOTS.EASY.phone),
            },
          ]),
        },
      };
      const history = {
        persistExecution: jest.fn(async () => true),
        saveInitialCheckpoint: jest.fn(async (_matchId: string, state: unknown) => state),
        getCheckpoint: jest.fn(async () => null),
        getCheckpointVersion: jest.fn(async (): Promise<number | null> => null),
        getCommandAdmission: jest.fn(async () => ({
          checkpointMatches: true,
          command: null as { fingerprint: string; resultingVersion: number } | null,
        })),
      };
      const runtime = new LudoRuntimeService(
        prisma as any,
        redis,
        new LudoRuntimeRepository(redis, { get: () => 3600 } as any),
        new GameEntryService(prisma as any, {} as any),
        { settleMatchResult: jest.fn(async () => undefined) } as any,
        history as any,
      );
      const published: string[] = [];
      const driver = new BotDriverService(
        prisma as any,
        runtime,
        { publishTurnGame: (r: any) => published.push(...r.events.map((e: any) => e.type)) } as any,
        { afterCommand: jest.fn(async () => undefined) } as any,
      );
      driver.onModuleInit();

      const joined = await runtime.getSnapshot('m3', 'human');
      await runtime.execute({
        matchId: 'm3',
        type: 'RESIGN',
        playerId: 'human',
        commandId: 'human-resigns',
        expectedVersion: joined.game.version,
      });

      let final = (await runtime.getStoredSnapshot('m3'))!;
      for (let i = 0; i < 200 && final.game.phase !== LudoMatchPhase.FINISHED; i += 1) {
        await sleep(5);
        final = (await runtime.getStoredSnapshot('m3'))!;
      }
      expect(final.game.phase).toBe(LudoMatchPhase.FINISHED);
      expect(final.game.winnerOrder[final.game.winnerOrder.length - 1]).toBe('human');
      expect(published).not.toContain('DICE_ROLLED'); // the bots never played on alone
      driver.onModuleDestroy();
    } finally {
      BotDriverService.delays = savedDelays;
      await cleanup();
    }
  }, 30_000);
});
