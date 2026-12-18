import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppEnv } from '../config/env';
import { FIRST_ENTRY_V1, LudoRulesetId } from '../games/ludo/domain/ludo.ruleset';
import { ludoRulesetFor } from '../realtime/ludo/ludo-ruleset.config';
import { COMMITTED_MATCH_STATUSES } from '../common/match-status';
import { normalizeEthiopianPhone } from '../common/utils/phone.util';
import { UserStatus } from '../generated/prisma/enums';
import { assignLudoColors, toColorWish } from '../games/ludo/domain/ludo.colors';
import { PrismaService } from '../prisma/prisma.service';
import { MatchJoinTracker } from '../realtime/match-join-tracker';
import { RedisService } from '../redis/redis.service';
import { KartaTableService } from '../realtime/karta/karta-table.service';
import { createPracticeMatch } from './practice-match';
import {
  PRACTICE_BOTS,
  PRACTICE_MULTI_GAMES,
  PRACTICE_RULES_VERSION,
  PRACTICE_SOURCE,
  PracticeGame,
  PracticeLevel,
  practiceBotLevels,
  practiceRulesFor,
} from './practice.constants';

export type PracticeStartResult = {
  /** Null for a Karta practice table (its rounds are matches of their own). */
  matchId: string | null;
  /** Karta 3–4 players: the practice table to open. */
  tableId?: string;
  /** Which game screen to open (LUDO | DAMA | KARTA). */
  gameCode: string;
  sessionCode: string | null;
  level: PracticeLevel | null;
  resumed: boolean;
};

const COMMAND_TTL_SECONDS = 300;

/**
 * Free practice against a bot. The match is an ordinary Ludo match (same
 * runtime, timers and recovery) with stake 0 and source PRACTICE; the bot's
 * turns are played by BotDriverService.
 */
@Injectable()
export class PracticeService {
  private readonly logger = new Logger(PracticeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly joins: MatchJoinTracker,
    @Optional() private readonly config?: ConfigService<AppEnv, true>,
    @Optional() private readonly tables?: KartaTableService,
  ) {}

  async start(
    userId: string,
    level: PracticeLevel,
    commandId: string,
    tokensToWin = 4,
    game: PracticeGame = 'LUDO',
    /** The game type (rules version) to practise; default the game's usual rules. */
    requestedRules?: string,
    /** Ludo only: players at the table, me included (2–4). */
    players = 2,
    /** Ludo only: the colour I want; absent = random. Bots take the rest. */
    color?: string,
    /** Ludo only: the experimental rule set asked for; absent = the live rules. */
    requestedRuleset?: typeof FIRST_ENTRY_V1,
  ): Promise<PracticeStartResult> {
    // Never a silent fallback: whoever asked for these odds must not get others.
    if (
      requestedRuleset &&
      (game !== 'LUDO' || !this.config?.get('LUDO_FIRST_ENTRY_PRACTICE', { infer: true }))
    ) {
      throw new ConflictException({
        code: 'LUDO_RULESET_NOT_AVAILABLE',
        message: 'This Ludo test is not open now.',
      });
    }
    if (players !== 2 && !PRACTICE_MULTI_GAMES.includes(game)) {
      throw new ConflictException({
        code: 'PRACTICE_PLAYERS_NOT_SUPPORTED',
        message: 'Only Ludo and Karta can be practised with more players.',
      });
    }
    const commandKey = this.redis.key('practice', 'cmd', userId, commandId);
    const previous = await this.redis.getJson<PracticeStartResult>(commandKey);
    if (previous) return previous;

    // One start at a time per player, so a double tap cannot create two matches.
    return this.redis.withLock(
      this.redis.key('lock', 'practice', userId),
      async () => {
        const user = await this.prisma.user.findUnique({
          where: { id: userId },
          select: { status: true, isBot: true },
        });
        if (!user || user.status !== UserStatus.ACTIVE || user.isBot) {
          throw new ForbiddenException({
            code: 'PLAYER_NOT_ELIGIBLE',
            message: 'Player is not eligible.',
          });
        }

        const committed = await this.prisma.matchParticipant.findFirst({
          where: { userId, match: { status: { in: COMMITTED_MATCH_STATUSES } } },
          select: {
            match: {
              select: {
                id: true,
                sessionCode: true,
                source: true,
                game: { select: { code: true } },
              },
            },
          },
        });
        // Already at a Karta table: back to a practice one, else finish the real one first.
        const table = await this.tables?.mine(userId);
        if (table) {
          if (table.practice)
            return {
              matchId: null,
              tableId: table.id,
              gameCode: 'KARTA',
              sessionCode: null,
              level: null,
              resumed: true,
            };
          throw new ConflictException({
            code: 'TABLE_ALREADY_SEATED',
            message: 'Leave your Karta table first.',
          });
        }
        if (committed) {
          // Already in a practice game: go back to it instead of failing.
          if (committed.match.source === PRACTICE_SOURCE) {
            return {
              matchId: committed.match.id,
              gameCode: committed.match.game.code,
              sessionCode: committed.match.sessionCode,
              level: null,
              resumed: true,
            };
          }
          throw new ConflictException({
            code: 'LOBBY_ACTIVE_MATCH',
            message: 'Finish your current match first.',
          });
        }

        const botLevels = practiceBotLevels(level, players);
        const bots = await this.prisma.user.findMany({
          where: {
            phoneNumber: {
              in: botLevels.map((botLevel) =>
                normalizeEthiopianPhone(PRACTICE_BOTS[botLevel].phone),
              ),
            },
          },
          select: { id: true, isBot: true, phoneNumber: true },
        });
        // Seat order follows the levels (the chosen one sits next to me).
        const botIds = botLevels
          .map(
            (botLevel) =>
              bots.find(
                (bot) =>
                  bot.isBot &&
                  bot.phoneNumber === normalizeEthiopianPhone(PRACTICE_BOTS[botLevel].phone),
              )?.id,
          )
          .filter((id): id is string => Boolean(id));
        const mode = await this.prisma.gameMode.findFirst({
          where: { enabled: true, playerCount: 2, game: { code: game, enabled: true } },
          orderBy: { stakeAmountMinor: 'asc' },
          select: { id: true, gameId: true, rulesVersion: true },
        });
        if (botIds.length !== botLevels.length || !mode) {
          throw new ServiceUnavailableException({
            code: 'PRACTICE_UNAVAILABLE',
            message: 'Practice is not set up yet (run the seed).',
          });
        }

        if (game === 'KARTA' && players > 2) {
          if (!this.tables || botIds.length !== botLevels.length)
            throw new ServiceUnavailableException({
              code: 'PRACTICE_UNAVAILABLE',
              message: 'Practice is not set up yet (run the seed).',
            });
          const table = await this.tables.createPractice(userId, botIds);
          const started: PracticeStartResult = {
            matchId: null,
            tableId: table.id,
            gameCode: game,
            sessionCode: null,
            level,
            resumed: false,
          };
          await this.redis.setJson(commandKey, started, COMMAND_TTL_SECONDS);
          this.logger.log(`practice_started user=${userId} game=KARTA table=${table.id}`);
          return started;
        }

        // The chosen type when it belongs to this game (practice is free, so
        // it needs no stake of that type); else Ludo's current rules, or the mode's.
        const rulesVersion =
          practiceRulesFor(game, requestedRules) ??
          (game === 'LUDO' ? PRACTICE_RULES_VERSION : mode.rulesVersion);
        const colors =
          game === 'LUDO' ? assignLudoColors([toColorWish(color)], botIds.length + 1) : undefined;
        const match = await this.createMatch(
          userId,
          botIds,
          mode,
          rulesVersion,
          tokensToWin,
          colors,
          // Practice plays the rules live matches get now, fixed for this match.
          game === 'LUDO' ? (requestedRuleset ?? ludoRulesetFor(this.config, new Date())) : null,
        );
        for (const botId of botIds) await this.joins.markJoined(match.id, botId); // bots are always "in the room"
        const result: PracticeStartResult = {
          matchId: match.id,
          gameCode: game,
          sessionCode: match.sessionCode,
          level,
          resumed: false,
        };
        await this.redis.setJson(commandKey, result, COMMAND_TTL_SECONDS);
        this.logger.log(
          `practice_started user=${userId} game=${game} level=${level} match=${match.id}`,
        );
        return result;
      },
      undefined,
      2000,
    );
  }

  private createMatch(
    userId: string,
    botIds: string[],
    mode: { id: string; gameId: string },
    rulesVersion: string,
    tokensToWin: number,
    colors?: string[],
    ruleset: LudoRulesetId | null = null,
  ) {
    return createPracticeMatch(this.prisma, {
      playerIds: [userId, ...botIds],
      mode,
      rulesVersion,
      tokensToWin,
      colors,
      ruleset,
    });
  }
}
