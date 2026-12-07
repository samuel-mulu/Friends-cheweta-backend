import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { KARTA_RANKS, KartaMatchRuntimeState, KartaRank } from '../games/karta';
import { PrismaService } from '../prisma/prisma.service';
import { KartaRuntimeService, KartaTurnTimerService } from '../realtime/karta/karta.game';
import { KartaTableService } from '../realtime/karta/karta-table.service';
import { RealtimePublisherService } from '../realtime/realtime-publisher.service';
import { BotLevelCache } from './bot-levels';
import { PracticeLevel } from './practice.constants';

export type KartaBotAction =
  | { playerId: string; type: 'CALL'; rank: KartaRank }
  | { playerId: string; type: 'FLIP' }
  | { playerId: string; type: 'SHUFFLE' };

/**
 * Pure: whether a bot dealer shuffles once this round (about half the rounds,
 * the same answer every time it is asked, so it never shuffles twice).
 */
export function botShufflesRound(matchId: string, round: number): boolean {
  let hash = round;
  for (let i = 0; i < matchId.length; i += 1) hash = (hash * 31 + matchId.charCodeAt(i)) >>> 0;
  return hash % 2 === 0;
}

/**
 * Pure: what the bot to act (if any) does now. Karta is pure luck, so every
 * level plays the same way: it calls a random rank and turns the cards at a
 * steady pace. A bot dealer may shuffle once while the chooser picks, like
 * a person would. [pickRank] is injectable for tests.
 */
export function decideKartaBotAction(
  state: KartaMatchRuntimeState,
  botLevels: ReadonlyMap<string, PracticeLevel>,
  pickRank: () => KartaRank = () => KARTA_RANKS[randomInt(KARTA_RANKS.length)],
): KartaBotAction | null {
  const { game } = state;
  if (game.phase !== 'PLAYING' || !game.currentPlayerId) return null;
  if (
    game.roundPhase === 'CALLING' &&
    botLevels.has(game.starterId) &&
    (game.shuffles ?? 0) === 0 &&
    botShufflesRound(game.matchId, game.round)
  ) {
    return { playerId: game.starterId, type: 'SHUFFLE' };
  }
  if (!botLevels.has(game.currentPlayerId)) return null;
  return game.roundPhase === 'CALLING'
    ? { playerId: game.currentPlayerId, type: 'CALL', rank: pickRank() }
    : { playerId: game.currentPlayerId, type: 'FLIP' };
}

/**
 * Plays the bots of Karta practice (1v1 and practice tables) through the
 * normal runtime: same validation, events, clock and persistence as a person.
 * The turn clock is the safety net if a scheduled action is lost (a restart).
 */
@Injectable()
export class KartaBotDriverService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KartaBotDriverService.name);
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly bots: BotLevelCache;
  private unsubscribe?: () => void;
  private unsubscribeTables?: () => void;

  /**
   * Pauses so people can follow (and the card animations finish). A bot
   * chooser facing a person who deals waits longer, so they can shuffle.
   */
  static delays = { CALL: 1200, CALL_FOR_PERSON: 3000, FLIP: 700, SHUFFLE: 900 };

  constructor(
    prisma: PrismaService,
    private readonly runtime: KartaRuntimeService,
    private readonly publisher: RealtimePublisherService,
    private readonly timer: KartaTurnTimerService,
    @Optional() private readonly tables?: KartaTableService,
  ) {
    this.bots = new BotLevelCache(prisma);
  }

  onModuleInit(): void {
    this.unsubscribe = this.runtime.onExecuted((state) => void this.consider(state));
    this.unsubscribeTables = this.tables?.onPracticeRound((state) => void this.consider(state));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    this.unsubscribeTables?.();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Schedule the bot's next action for this match, if one is due. */
  async consider(state: KartaMatchRuntimeState): Promise<void> {
    const matchId = state.game.matchId;
    if (this.timers.has(matchId)) return; // already scheduled; it re-decides when it fires
    const levels = await this.levels(state);
    const action = decideKartaBotAction(state, levels);
    if (!action) return;
    const delays = KartaBotDriverService.delays;
    const delay =
      action.type === 'CALL' && !levels.has(state.game.starterId)
        ? delays.CALL_FOR_PERSON
        : delays[action.type];
    this.timers.set(
      matchId,
      setTimeout(() => void this.act(matchId), delay),
    );
  }

  private async act(matchId: string): Promise<void> {
    this.timers.delete(matchId);
    try {
      const state = await this.runtime.getStoredSnapshot(matchId);
      if (!state) return;
      const action = decideKartaBotAction(state, await this.levels(state));
      if (!action) return;
      const result = await this.runtime.execute({
        matchId,
        ...action,
        commandId: `bot:${matchId}:${state.game.version}:${action.type}`,
        expectedVersion: state.game.version,
      });
      this.publisher.publishTurnGame(result, this.runtime.definition);
      await this.timer.afterCommand(result.state, action.playerId);
    } catch (error) {
      // Usually a race with the person's resign or a timeout; the next command brings the bot back.
      this.logger.warn(`karta_bot_failed match=${matchId} reason=${(error as Error).message}`);
    }
  }

  private levels(state: KartaMatchRuntimeState): Promise<Map<string, PracticeLevel>> {
    return this.bots.levels(state.game.players.map((player) => player.userId));
  }
}
