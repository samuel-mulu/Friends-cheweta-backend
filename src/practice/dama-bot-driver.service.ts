import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DamaMove, DamaPhase, missedCaptureIsClaimable } from '../games/dama/domain';
import {
  DamaMatchRuntimeState,
  carefulMoves,
  colorOfPlayer,
  currentLegalMoves,
} from '../games/dama/runtime';
import { damaBotFor, seededRandom } from '../games/dama/simulation';
import { PrismaService } from '../prisma/prisma.service';
import { DamaRuntimeService } from '../realtime/dama/dama-runtime.service';
import { DamaTurnTimerService } from '../realtime/dama/dama-turn-timer.service';
import { RealtimePublisherService } from '../realtime/realtime-publisher.service';
import { BotLevelCache } from './bot-levels';
import { PracticeLevel } from './practice.constants';

/** Pure: the bot's move when it is a bot's turn, else null. */
export function decideDamaBotMove(
  state: DamaMatchRuntimeState,
  botLevels: ReadonlyMap<string, PracticeLevel>,
): { playerId: string; move: DamaMove } | null {
  const { game } = state;
  if (game.phase !== DamaPhase.PLAYING || !game.currentPlayerId) return null;
  const level = botLevels.get(game.currentPlayerId);
  if (!level) return null;
  const moves = currentLegalMoves(state);
  if (moves.length === 0) return null;
  const bot = damaBotFor(level, game.version + 1);
  // Claim rules: EASY plays anything, NORMAL sometimes misses a capture, HARD never.
  const careful =
    level === 'HARD' || (level === 'NORMAL' && seededRandom(game.version + 7)() >= 0.15);
  return {
    playerId: game.currentPlayerId,
    move: bot.choose(
      game,
      colorOfPlayer(game, game.currentPlayerId),
      careful ? carefulMoves(game.rulesVersion, moves) : moves,
    ),
  };
}

/** How often a bot notices a missed capture (claim rules). */
const NOTICES: Record<PracticeLevel, number> = { EASY: 0.3, NORMAL: 0.65, HARD: 1 };

/**
 * Pure: the missed piece the bot claims before its move, else null. It only
 * claims when it is right; how often it notices is its level.
 */
export function decideDamaBotClaim(
  state: DamaMatchRuntimeState,
  botLevels: ReadonlyMap<string, PracticeLevel>,
): { playerId: string; square: number } | null {
  const { game, secret } = state;
  if (game.phase !== DamaPhase.PLAYING || !game.currentPlayerId || !game.claimOpen) return null;
  if (!missedCaptureIsClaimable(game.rulesVersion) || !secret?.missed.length) return null;
  const level = botLevels.get(game.currentPlayerId);
  if (!level || seededRandom(game.version + 13)() >= NOTICES[level]) return null;
  return { playerId: game.currentPlayerId, square: secret.missed[0] };
}

/**
 * Plays the bot's moves in Dama practice through the normal runtime (same
 * validation, events, clock and persistence as a person). The turn clock is
 * the safety net if a scheduled move is lost (e.g. a restart).
 */
@Injectable()
export class DamaBotDriverService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DamaBotDriverService.name);
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly bots: BotLevelCache;
  private unsubscribe?: () => void;

  /** Pause before the bot moves, so the person can follow (and animations finish). */
  static thinkMs = 900;

  constructor(
    prisma: PrismaService,
    private readonly runtime: DamaRuntimeService,
    private readonly publisher: RealtimePublisherService,
    private readonly timer: DamaTurnTimerService,
  ) {
    this.bots = new BotLevelCache(prisma);
  }

  onModuleInit(): void {
    this.unsubscribe = this.runtime.onExecuted((state) => void this.consider(state));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  async consider(state: DamaMatchRuntimeState): Promise<void> {
    const matchId = state.game.matchId;
    if (this.timers.has(matchId) || state.game.phase !== DamaPhase.PLAYING) return;
    const levels = await this.bots.levels(state.game.players.map((player) => player.userId));
    if (!state.game.currentPlayerId || !levels.has(state.game.currentPlayerId)) return;
    this.timers.set(
      matchId,
      setTimeout(() => void this.act(matchId), DamaBotDriverService.thinkMs),
    );
  }

  private async act(matchId: string): Promise<void> {
    this.timers.delete(matchId);
    try {
      const state = await this.runtime.getStoredSnapshot(matchId);
      if (!state) return;
      const levels = await this.bots.levels(state.game.players.map((player) => player.userId));
      // A claim first; its result brings the bot back here for the move.
      const claim = decideDamaBotClaim(state, levels);
      const decision = claim ? null : decideDamaBotMove(state, levels);
      const playerId = claim?.playerId ?? decision?.playerId;
      if (!playerId) return;
      const envelope = {
        matchId,
        playerId,
        commandId: `bot:${matchId}:${state.game.version}`,
        expectedVersion: state.game.version,
      };
      const result = await this.runtime.execute(
        claim
          ? { ...envelope, type: 'CLAIM', square: claim.square }
          : { ...envelope, type: 'MOVE', path: decision!.move.path },
      );
      this.publisher.publishTurnGame(result, this.runtime.definition);
      await this.timer.afterCommand(result.state, playerId);
    } catch (error) {
      // Usually a race with the player's resign or a timeout; the next command brings the bot back.
      this.logger.warn(`dama_bot_failed match=${matchId} reason=${(error as Error).message}`);
    }
  }
}
