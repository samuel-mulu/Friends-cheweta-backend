import {
  ForbiddenException,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { GameEntryService } from '../../game-entry/game-entry.service';
import { MatchStatus } from '../../generated/prisma/enums';
import {
  MatchHistoryService,
  StaleRuntimeStateError,
} from '../../match-history/match-history.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisLock, RedisService } from '../../redis/redis.service';
import { SettlementService } from '../../settlement/settlement.service';
import { PerKeyQueue } from '../match-persistence.queue';
import { PendingCommand, RuntimeCommitRefusedError, RuntimeStore } from '../runtime-store';
import {
  TurnGameCommand,
  TurnGameDefinition,
  TurnGameEvent,
  TurnGameState,
} from './turn-game.definition';

export type TurnGameExecution<S, E> = {
  commandId: string;
  version: number;
  duplicate: boolean;
  state: S;
  events: E[];
};

export type TurnGameParticipantView = { userId: string; fullName: string; seat: number } & Record<
  string,
  unknown
>;

const SLOW_COMMAND_MS = 100;
/** How long a player's command waits for the match lock before RESOURCE_BUSY. */
const COMMAND_LOCK_WAIT_MS = 500;
/** Matches whose Redis snapshot this process has checked against PostgreSQL (bounded). */
const MAX_VERIFIED_MATCHES = 20_000;

/**
 * The result is committed in Redis but not yet in PostgreSQL (database
 * error). Nothing was published; it is finished by the next command, a
 * snapshot read or the retry job, and then shown. Clients resync.
 */
export const MATCH_SAVE_PENDING = 'MATCH_SAVE_PENDING';

export type TurnGameExecuteOptions = {
  /** 0 = do not wait for a busy match (timers: they try again on the next tick). */
  lockWaitMs?: number;
};

/**
 * Authoritative runtime for a turn game. Under the match lock a command is
 * validated, committed to Redis with one fenced, versioned write (only while
 * the lock is still ours, only on top of the version it was computed from),
 * and its history and checkpoint are saved to PostgreSQL. Only then is it
 * acknowledged and published, so a result anyone has seen is durable and a
 * Redis loss can always be recovered from PostgreSQL. Status and settlement
 * follow in order per match, off the hot path, with a retry set.
 */
export class TurnGameRuntime<
  S extends TurnGameState,
  C extends TurnGameCommand,
  E extends TurnGameEvent,
> implements OnApplicationShutdown {
  protected readonly logger: Logger;
  private readonly executedListeners = new Set<(state: S) => void>();
  private readonly recoveredListeners = new Set<
    (matchId: string, recovered: PendingCommand<E>[]) => void
  >();
  private readonly persistence = new PerKeyQueue();
  /** matchId -> snapshot version known to match PostgreSQL (skips the stale check). */
  private readonly verifiedVersions = new Map<string, number>();

  constructor(
    readonly definition: TurnGameDefinition<S, C, E>,
    protected readonly prisma: PrismaService,
    protected readonly redis: RedisService,
    readonly store: RuntimeStore<S>,
    private readonly gameEntry: GameEntryService,
    private readonly settlement: SettlementService,
    private readonly history: MatchHistoryService,
  ) {
    this.logger = new Logger(`${definition.code}Runtime`);
  }

  async getSnapshot(matchId: string, userId: string): Promise<S> {
    if (!(await this.store.getSnapshot(matchId))) await this.assertParticipant(matchId, userId);
    // Never show a result that is not durable yet: finish it first.
    await this.finishPending(matchId);
    const state = await this.ensureSnapshot(matchId);
    this.assertPlayer(state, userId);
    await this.store.refreshSnapshotTtl(matchId);
    return state;
  }

  getStoredSnapshot(matchId: string): Promise<S | null> {
    return this.store.getSnapshot(matchId);
  }

  async discardRuntime(matchId: string): Promise<void> {
    await this.store.deleteSnapshot(matchId);
  }

  /** In-process notification after every committed, non-duplicate command (bots). */
  onExecuted(listener: (state: S) => void): () => void {
    this.executedListeners.add(listener);
    return () => this.executedListeners.delete(listener);
  }

  /**
   * Committed commands whose PostgreSQL save was finished later (after a
   * database error or a crash): their events were never published. Called
   * once per command, by whichever finisher cleared it, oldest first.
   */
  onRecovered(listener: (matchId: string, recovered: PendingCommand<E>[]) => void): () => void {
    this.recoveredListeners.add(listener);
    return () => this.recoveredListeners.delete(listener);
  }

  async getParticipantViews(matchId: string, state: S): Promise<TurnGameParticipantView[]> {
    const rows = await this.prisma.matchParticipant.findMany({
      where: { matchId },
      orderBy: { seat: 'asc' },
      include: { user: { select: { fullName: true } } },
    });
    return rows.map((row) => ({
      userId: row.userId,
      fullName: row.user.fullName,
      seat: row.seat,
      ...(this.definition.playerInfo?.(state, row.userId) ?? {}),
    }));
  }

  async execute(
    command: C & { matchId: string },
    options: TurnGameExecuteOptions = {},
  ): Promise<TurnGameExecution<S, E>> {
    const { matchId, ...runtimeCommand } = command;
    const startedAt = Date.now();
    let lockWaitMs = 0;

    const execution = await this.redis.withLock(
      this.store.lockKey(matchId),
      async (lock: RedisLock): Promise<TurnGameExecution<S, E>> => {
        lockWaitMs = Date.now() - startedAt;
        const fingerprint = JSON.stringify(command);
        const duplicateOf = (current: S): TurnGameExecution<S, E> => ({
          commandId: command.commandId,
          version: current.game.version,
          duplicate: true,
          state: current,
          events: [],
        });
        // Earlier results first: a command never builds on, or shows, a
        // state that is not durable yet.
        await this.finishPending(matchId);

        const previous = await this.store.getCommand(matchId, command.commandId);
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw new Error('COMMAND_ID_REUSE');
          return duplicateOf(await this.ensureSnapshot(matchId));
        }

        const state = await this.ensureSnapshot(matchId);
        this.assertPlayer(state, command.playerId);
        let result: { state: S; events: E[] };
        try {
          result = this.definition.execute(state, runtimeCommand as unknown as C);
        } catch (error) {
          // A retry whose Redis record was lost (Redis restart) but whose
          // result PostgreSQL has: the original result, never a second run.
          if (
            (error as Error).message === 'MATCH_VERSION_CONFLICT' &&
            (await this.history.hasCommand(matchId, command.commandId))
          ) {
            return duplicateOf(state);
          }
          throw error;
        }
        try {
          await this.store.commitCommand({
            matchId,
            commandId: command.commandId,
            fingerprint,
            state: result.state,
            previousVersion: state.game.version,
            resultingVersion: result.state.game.version,
            events: result.events,
            lock,
          });
        } catch (error) {
          if (error instanceof RuntimeCommitRefusedError) {
            // Lock expired and someone else moved on, or the state changed
            // under us: nothing was written. The client resyncs and retries.
            this.logger.warn(
              `${this.definition.key}_commit_refused match=${matchId} command=${command.commandId} reason=${error.reason}`,
            );
            this.verifiedVersions.delete(matchId);
            throw new Error('MATCH_VERSION_CONFLICT');
          }
          throw error;
        }
        await this.finishPending(matchId, result.state, command.commandId);
        this.markVerified(matchId, result.state);
        return {
          commandId: command.commandId,
          version: result.state.game.version,
          duplicate: false,
          state: result.state,
          events: result.events,
        };
      },
      undefined,
      options.lockWaitMs ?? COMMAND_LOCK_WAIT_MS,
    );

    if (!execution.duplicate) {
      for (const listener of this.executedListeners) {
        try {
          listener(execution.state);
        } catch (error) {
          this.logger.warn(
            `executed_listener_failed match=${matchId} reason=${(error as Error).message}`,
          );
        }
      }
      void this.persistence.enqueue(matchId, () =>
        this.syncAfterCommit(matchId, command.commandId, execution.state),
      );
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed > SLOW_COMMAND_MS) {
      this.logger.warn(
        `command_slow game=${this.definition.key} type=${command.type} match=${matchId} command_ms=${elapsed} lock_wait_ms=${lockWaitMs}`,
      );
    }
    return execution;
  }

  flushPersistence(matchId?: string): Promise<void> {
    return this.persistence.flush(matchId);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.persistence.flush();
  }

  /** Maintenance: re-apply checkpoint + status/settlement for matches whose post-commit step failed. */
  async retryPostCommit(): Promise<void> {
    const matchIds = await this.redis.raw().sMembers(this.store.postCommitRetryKey());
    for (const matchId of matchIds.slice(0, 25)) {
      try {
        await this.finishPending(matchId);
        const state = await this.store.getSnapshot(matchId);
        if (state) {
          await this.history.saveCheckpoint(matchId, state);
          await this.syncMatchStatus(state);
        }
        await this.redis.raw().sRem(this.store.postCommitRetryKey(), matchId);
      } catch (error) {
        this.logger.warn(
          `${this.definition.key}_post_commit_retry_failed match=${matchId} reason=${(error as Error).message}`,
        );
      }
    }
  }

  /**
   * The rule set a match is played with: the one stored on the match row at
   * creation, then copied into its first live state. Games without rule
   * sets: none.
   */
  protected rulesetFor(_match: { ruleset?: string | null }): string | undefined {
    return undefined;
  }

  /** True while the match can still be cancelled and refunded (nobody has really played yet). */
  private stillCancellable(state: S): boolean {
    return this.definition.isPreGame?.(state) ?? state.game.version === 0;
  }

  /**
   * Save to PostgreSQL every committed command of [matchId] that is not there
   * yet (history + checkpoint), oldest first, then clear them. Idempotent and
   * safe to run concurrently. [latest] is the newest state when the caller
   * has it (saves a Redis read); [ownCommandId] is the caller's own command
   * (published by the caller, not as a recovery). Throws MATCH_SAVE_PENDING
   * when PostgreSQL fails: the entries stay (and the match is in the retry
   * set). A stale branch (see StaleRuntimeStateError) is discarded and the
   * durable state put back: MATCH_VERSION_CONFLICT.
   */
  private async finishPending(matchId: string, latest?: S, ownCommandId?: string): Promise<void> {
    const pending = await this.store.getPending<E>(matchId);
    if (pending.length === 0) return;
    let state: S | null = null;
    try {
      state = latest ?? (await this.store.getSnapshot(matchId));
      if (!state) return; // gone with Redis: never acknowledged, nothing to finish
      for (const entry of pending) {
        await this.history.persistExecution({
          matchId,
          commandId: entry.commandId,
          state,
          events: entry.events,
          resultingVersion: entry.resultingVersion,
        });
      }
      const removed = new Set(
        await this.store.clearPending(
          matchId,
          pending.map((entry) => entry.commandId),
        ),
      );
      const recovered = pending.filter(
        (entry) => removed.has(entry.commandId) && entry.commandId !== ownCommandId,
      );
      if (recovered.length > 0) this.notifyRecovered(matchId, recovered, state);
    } catch (error) {
      if (error instanceof StaleRuntimeStateError && state) {
        await this.discardStaleBranch(matchId, state, pending);
        return;
      }
      this.logger.error(
        `${this.definition.key}_persist_failed match=${matchId} pending=${pending.length} reason=${(error as Error).message}`,
      );
      throw new ServiceUnavailableException({
        code: MATCH_SAVE_PENDING,
        message: 'Saving the move is delayed. Reconnecting…',
      });
    }
  }

  private notifyRecovered(matchId: string, recovered: PendingCommand<E>[], state: S): void {
    this.logger.warn(
      `${this.definition.key}_pending_recovered match=${matchId} commands=${recovered.length}`,
    );
    const listeners: Array<() => void> = [
      ...[...this.recoveredListeners].map((listener) => () => listener(matchId, recovered)),
      // Bots and tables react to the state they missed, as after any command.
      ...[...this.executedListeners].map((listener) => () => listener(state)),
    ];
    for (const run of listeners) {
      try {
        run();
      } catch (error) {
        this.logger.warn(
          `recovered_listener_failed match=${matchId} reason=${(error as Error).message}`,
        );
      }
    }
  }

  /**
   * PostgreSQL refused [pending] as not continuing its history. A race with
   * another finisher (the entries are gone, or the live state moved on) is
   * not that: nothing to do. Otherwise Redis held a stale branch (restored
   * from an older save, then played on): those commands were never
   * acknowledged, so they are dropped and the durable state is put back.
   */
  private async discardStaleBranch(
    matchId: string,
    usedState: S,
    pending: PendingCommand<E>[],
  ): Promise<void> {
    const still = new Set((await this.store.getPending<E>(matchId)).map((e) => e.commandId));
    const current = await this.store.getSnapshot(matchId);
    const raced =
      !pending.some((entry) => still.has(entry.commandId)) ||
      (current !== null && current.game.version !== usedState.game.version);
    if (raced) return;
    const durable = await this.history.getCheckpoint<S>(matchId);
    this.logger.error(
      `${this.definition.key}_stale_branch_discarded match=${matchId} redis_version=${usedState.game.version} durable_version=${durable?.game.version ?? 'none'} commands=${pending.length}`,
    );
    if (durable) await this.store.replaceSnapshotIfVersion(matchId, usedState.game.version, durable);
    await this.store.discardPending(
      matchId,
      pending.map((entry) => entry.commandId),
    );
    this.verifiedVersions.delete(matchId);
    throw new Error('MATCH_VERSION_CONFLICT');
  }

  private markVerified(matchId: string, state: S): void {
    if (this.definition.isFinished(state)) {
      this.verifiedVersions.delete(matchId);
      return;
    }
    if (this.verifiedVersions.size >= MAX_VERIFIED_MATCHES && !this.verifiedVersions.has(matchId)) {
      // Oldest first (insertion order); an evicted match is simply checked again.
      const oldest = this.verifiedVersions.keys().next().value;
      if (oldest !== undefined) this.verifiedVersions.delete(oldest);
    }
    this.verifiedVersions.set(matchId, state.game.version);
  }

  /**
   * A Redis snapshot older than PostgreSQL's checkpoint (Redis restarted from
   * an older save) must not be played on: put the durable state back. Checked
   * once per version this process has not seen itself.
   */
  private async freshest(matchId: string, existing: S): Promise<S> {
    if (this.verifiedVersions.get(matchId) === existing.game.version) return existing;
    const durableVersion = await this.history.getCheckpointVersion(matchId);
    if (durableVersion === null || durableVersion <= existing.game.version) {
      this.markVerified(matchId, existing);
      return existing;
    }
    const durable = await this.history.getCheckpoint<S>(matchId);
    if (!durable) return existing;
    this.logger.warn(
      `${this.definition.key}_stale_snapshot_replaced match=${matchId} redis_version=${existing.game.version} durable_version=${durable.game.version}`,
    );
    await this.store.replaceSnapshotIfVersion(matchId, existing.game.version, durable);
    const now = (await this.store.getSnapshot(matchId)) ?? durable;
    this.markVerified(matchId, now);
    return now;
  }

  /** Status and settlement after a durable command (in order per match; retried on failure). */
  private async syncAfterCommit(matchId: string, commandId: string, state: S): Promise<void> {
    try {
      await this.syncMatchStatus(state);
      // Every commit puts the match in the retry set (crash safety); once
      // its history and status are both saved it can leave it.
      if ((await this.store.getPending(matchId)).length === 0) {
        await this.redis.raw().sRem(this.store.postCommitRetryKey(), matchId);
      }
    } catch (error) {
      this.logger.error(
        `${this.definition.key}_post_commit_failed match=${matchId} command=${commandId} reason=${(error as Error).message}`,
      );
      await this.redis
        .raw()
        .sAdd(this.store.postCommitRetryKey(), matchId)
        .catch(() => undefined);
    }
  }

  private async ensureSnapshot(matchId: string): Promise<S> {
    const stored = await this.store.getSnapshot(matchId);
    if (stored) {
      const existing = await this.freshest(matchId, stored);
      // Only a match nobody has acted in yet can still be cancelled (refund).
      if (this.stillCancellable(existing)) await this.gameEntry.assertPlayable(matchId);
      return existing;
    }

    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      include: { game: true, participants: { orderBy: { seat: 'asc' } } },
    });
    if (!match)
      throw new NotFoundException({ code: 'MATCH_NOT_FOUND', message: 'Match not found.' });
    if (match.game.code !== this.definition.code) {
      throw new NotFoundException({
        code: 'WRONG_GAME',
        message: `This is not a ${this.definition.code} match.`,
      });
    }
    if (([MatchStatus.CANCELLED, MatchStatus.ABORTED] as MatchStatus[]).includes(match.status)) {
      throw new ServiceUnavailableException({
        code: 'MATCH_NOT_ACTIVE',
        message: 'This match is no longer active.',
      });
    }
    if (
      (
        [MatchStatus.PLAYING, MatchStatus.FINISHING, MatchStatus.FINISHED] as MatchStatus[]
      ).includes(match.status)
    ) {
      const durable = await this.history.getCheckpoint<S>(matchId);
      if (!durable) {
        throw new ServiceUnavailableException({
          code: 'RUNTIME_SNAPSHOT_MISSING',
          message: 'The live match state and its checkpoint are unavailable.',
        });
      }
      const restored = await this.store.saveSnapshotIfAbsent(matchId, durable);
      if (restored.game.version === durable.game.version) this.markVerified(matchId, restored);
      return restored;
    }
    if (!this.definition.isRulesVersion(match.rulesVersion)) {
      throw new ServiceUnavailableException({
        code: 'UNSUPPORTED_RULES_VERSION',
        message: `Unsupported rules version: ${match.rulesVersion}`,
      });
    }
    await this.gameEntry.assertPlayable(matchId);

    // Redis lost a match that was already started (e.g. during the starting
    // rolls, still READY): continue from its checkpoint, never from scratch.
    const saved = await this.history.getCheckpoint<S>(matchId);
    if (saved) {
      const restored = await this.store.saveSnapshotIfAbsent(matchId, saved);
      if (restored.game.version === saved.game.version) this.markVerified(matchId, restored);
      return restored;
    }

    const ids = match.participants.map((participant) => participant.userId);
    const min = this.definition.minPlayers ?? 2;
    const max = this.definition.maxPlayers ?? 2;
    if (ids.length < min || ids.length > max) {
      throw new ServiceUnavailableException({
        code: 'INVALID_PLAYER_COUNT',
        message: `This game needs ${min === max ? min : `${min} to ${max}`} players.`,
      });
    }
    const initial = this.definition.create(match.id, ids, match.rulesVersion, {
      tokensToWin: match.tokensToWin,
      colors: match.participants.map((participant) => participant.color),
      ruleset: this.rulesetFor(match),
    });
    // Players joining at once all reach here; one snapshot wins, and only its
    // creator (who gets its own object back) writes the first checkpoint.
    const state = await this.store.saveSnapshotIfAbsent(matchId, initial);
    if (state === initial) await this.history.saveCheckpoint(matchId, state);
    return state;
  }

  private assertPlayer(state: S, userId: string): void {
    if (!state.game.players.some((player) => player.userId === userId)) {
      throw new ForbiddenException({
        code: 'MATCH_ACCESS_DENIED',
        message: 'You are not part of this match.',
      });
    }
  }

  private async assertParticipant(matchId: string, userId: string): Promise<void> {
    const participant = await this.prisma.matchParticipant.findUnique({
      where: { matchId_userId: { matchId, userId } },
      select: { id: true },
    });
    if (participant) return;
    const exists = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: { id: true },
    });
    if (!exists)
      throw new NotFoundException({ code: 'MATCH_NOT_FOUND', message: 'Match not found.' });
    throw new ForbiddenException({
      code: 'MATCH_ACCESS_DENIED',
      message: 'You are not part of this match.',
    });
  }

  /** Durable status from the authoritative state. Idempotent (live path and retries). */
  private async syncMatchStatus(state: S): Promise<void> {
    const { game } = state;
    const finished = this.definition.isFinished(state);
    if (!finished && this.stillCancellable(state)) return; // nobody has acted yet

    await this.prisma.match.updateMany({
      where: { id: game.matchId, status: MatchStatus.READY, entrySecuredAt: { not: null } },
      data: { status: MatchStatus.PLAYING, startedAt: new Date() },
    });
    if (!finished) return;

    const draw = game.result === 'DRAW';
    await this.prisma.match.updateMany({
      where: { id: game.matchId, status: { in: [MatchStatus.READY, MatchStatus.PLAYING] } },
      data: {
        status: MatchStatus.FINISHING,
        winnerOrder: game.winnerOrder,
        resultVersion: game.version,
        isDraw: draw,
      },
    });
    try {
      if (draw) await this.settlement.settleDraw(game.matchId);
      else await this.settlement.settleMatchResult(game.matchId, game.winnerOrder);
    } catch (error) {
      // The FINISHING reconciler retries settlement.
      this.logger.error(`Settlement pending for ${game.matchId}: ${(error as Error).message}`);
    }
  }
}
