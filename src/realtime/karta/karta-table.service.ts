import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { COMMITTED_MATCH_STATUSES } from '../../common/match-status';
import { KARTA_TABLE_V1, KartaMatchRuntimeState } from '../../games/karta';
import { MatchStatus } from '../../generated/prisma/enums';
import { LobbyService } from '../../lobby/lobby.service';
import { CUSTOM_STAKE_MAX_MINOR, CUSTOM_STAKE_MIN_MINOR } from '../../lobby/lobby.types';
import { MatchCreationService } from '../../match-creation/match-creation.service';
import { createPracticeMatch } from '../../practice/practice-match';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { SettlementService } from '../../settlement/settlement.service';
import { MatchJoinTracker } from '../match-join-tracker';
import { PresenceService } from '../presence.service';
import { RealtimePublisherService } from '../realtime-publisher.service';
import { KartaRuntimeService, KartaTurnTimerService } from './karta.game';
import { KartaSideStakeService } from './karta-side-stake.service';
import { KartaSideStakeView, stakeRound } from './karta-side-stakes';
import {
  CALL_AFTER_ROUND_MS,
  CALL_ANSWER_MS,
  KartaCallAnswer,
  KartaTable,
  TOP_UP_GRACE_MS,
  afterRound,
  benchForBalance,
  callDue,
  canStart,
  cannotCall,
  freeSeats,
  inRound,
  leaveOpenRoom,
  nextRoundSeats,
  resolveCall,
  seatedIds,
  sitIn,
  sitOut,
  waitIfShort,
  withRoundResult,
  withoutPlayer,
} from './karta-table.rules';

/** Pause after a round so everyone sees who won before the next one starts. */
const ROUND_PAUSE_MS = 3500;
/** Gap before a round when someone could stake on it (3+ seated, real money). */
const STAKE_WINDOW_MS = 6000;
/** Practice: a short breath between rounds. */
const PRACTICE_PAUSE_MS = 2000;
/** A stake offer or a stake change holds the gap at most this long… */
const HOLD_MS = 20_000;
/** …and the whole gap never longer than this, so nobody can stall a table. */
const MAX_GAP_MS = 45_000;
/** After the last answer, the round starts this soon. */
const RESUME_MS = 1500;
/** After a stake call is decided, everyone sees who is in for this long. */
const CALL_RESULT_MS = 3000;
/** Tables live while they are used; every change refreshes this. */
const TABLE_TTL_SECONDS = 60 * 60;
const TICK_MS = 1000;
/** Every this many ticks, look for cancelled rounds, idle rooms and stranded stakes. */
const RECOVER_EVERY_TICKS = 10;
const LOCK_WAIT_MS = 2000;
/** Words for the stake-call and sit-out refusals. */
const CALL_ERRORS: Record<string, string> = {
  TABLE_PRACTICE: 'Practice has no stakes.',
  TABLE_NOT_STARTED: 'Start the room first.',
  TABLE_CALL_OPEN: 'A call is already open. Answer it first.',
  TABLE_SITTING_OUT: 'Come back in to call a stake.',
  TABLE_CALL_USED: 'You already called this round.',
  TABLE_IN_ROUND: 'Finish this round first.',
  TABLE_NEED_TWO: 'Two players must stay in.',
};

/** The hidden mode every player-made room plays on (its stake travels on the table). */
const ROOM_MODE_CODE = 'KARTA_ROOM';

type MatchSummary = {
  id: string;
  rulesVersion?: string;
  gameId?: string;
  gameModeId?: string;
  stakeAmountMinor?: string;
  platformFeeBps?: number;
  participants?: Array<{ userId: string; seat: number }>;
  gameMode?: { playerCount?: number } & Record<string, unknown>;
} & Record<string, unknown>;

/** What players and the lobby see of a table. */
export type KartaTableView = Omit<KartaTable, 'leaving' | 'botIds' | 'callRounds'> & {
  players: Array<{ userId: string; fullName: string }>;
  freeSeats: number;
};

/**
 * Karta rooms (KARTA_TABLE_V1): up to four seats, rounds chained by the
 * queue rule (winner deals again, loser to the back, first in line chooses).
 * Each round is an ordinary 1v1 Karta match (stake locked when it is
 * created, settled when it ends), so money uses the same, proven path as
 * every other match. This service decides who plays next, holds the gap
 * between rounds while stakes are agreed, and runs practice tables with bots.
 *
 * A room is made by a player (OPEN), started by its host, and listed to the
 * whole game while a seat is free. State lives in Redis; every change runs
 * under the table's lock, and the next round's match uses a unique
 * matchmaking key, so it is never created twice even if two servers try.
 */
@Injectable()
export class KartaTableService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KartaTableService.name);
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private ticks = 0;
  private unsubscribe?: () => void;
  private readonly practiceRoundListeners = new Set<(state: KartaMatchRuntimeState) => void>();

  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
    private readonly lobby: LobbyService,
    private readonly matchCreation: MatchCreationService,
    private readonly settlement: SettlementService,
    private readonly presence: PresenceService,
    private readonly publisher: RealtimePublisherService,
    private readonly runtime: KartaRuntimeService,
    private readonly turnTimer: KartaTurnTimerService,
    private readonly sideStakes: KartaSideStakeService,
    private readonly joins: MatchJoinTracker,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.runtime.onExecuted((state) => {
      if (state.game.rulesVersion === KARTA_TABLE_V1 && state.game.phase === 'FINISHED') {
        void this.onRoundFinished(state).catch((error: Error) =>
          this.logger.warn(`round_end_failed match=${state.game.matchId} ${error.message}`),
        );
      }
    });
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    if (this.timer) clearInterval(this.timer);
  }

  /** A practice round was set up (its state loaded): its bots may act first. */
  onPracticeRound(listener: (state: KartaMatchRuntimeState) => void): () => void {
    this.practiceRoundListeners.add(listener);
    return () => this.practiceRoundListeners.delete(listener);
  }

  /** A player makes a room: they host it, deal its first round, and wait for others. */
  async create(
    userId: string,
    input: { stakeMinor: number; maxSeats: number },
  ): Promise<KartaTableView> {
    if (!Number.isInteger(input.maxSeats) || input.maxSeats < 2 || input.maxSeats > 4)
      throw new BadRequestException({
        code: 'TABLE_SEATS_INVALID',
        message: 'Choose 2 to 4 seats.',
      });
    const stake = this.validStake(input.stakeMinor);
    await this.assertFree(userId, stake);
    const mode = await this.roomMode();
    const table: KartaTable = {
      id: randomUUID(),
      gameId: mode.gameId,
      gameModeId: mode.id,
      stakeMinor: stake.toString(),
      platformFeeBps: mode.platformFeeBps,
      maxSeats: input.maxSeats,
      starterId: userId,
      receiverId: null,
      queue: [],
      round: 0,
      matchId: null,
      status: 'OPEN',
      nextAt: null,
      hostId: userId,
      practice: false,
      holdUntil: null,
      last: null,
      leaving: [],
      createdAt: new Date().toISOString(),
    };
    await this.save(table);
    await this.leaveLobby(userId);
    this.logger.log(
      `room_created table=${table.id} host=${userId} stake=${stake} seats=${input.maxSeats}`,
    );
    await this.broadcast(table);
    return this.view(table);
  }

  /**
   * Practice with bots: the person deals first, the bots wait in line. It
   * starts at once; when the person leaves, it closes (bots never play on alone).
   */
  async createPractice(userId: string, botIds: string[]): Promise<KartaTableView> {
    const mode = await this.roomMode();
    const table: KartaTable = {
      id: randomUUID(),
      gameId: mode.gameId,
      gameModeId: mode.id,
      stakeMinor: '0',
      platformFeeBps: 0,
      maxSeats: botIds.length + 1,
      starterId: userId,
      receiverId: null,
      queue: [...botIds],
      round: 0,
      matchId: null,
      status: 'BETWEEN',
      nextAt: Date.now() + PRACTICE_PAUSE_MS,
      hostId: userId,
      practice: true,
      botIds: [...botIds],
      holdUntil: null,
      gapStartedAt: Date.now(),
      last: null,
      leaving: [],
      createdAt: new Date().toISOString(),
    };
    await this.save(table);
    await this.redis.raw().zAdd(this.betweenKey(), [{ score: table.nextAt!, value: table.id }]);
    this.logger.log(`practice_table_created table=${table.id} user=${userId}`);
    await this.broadcast(table);
    return this.view(table);
  }

  /** The host starts an open room (or it starts itself when full). */
  async start(userId: string): Promise<KartaTableView> {
    const tableId = await this.requireSeat(userId);
    return this.locked(tableId, async () => {
      const table = await this.require(tableId);
      if (!canStart(table, userId))
        throw new ForbiddenException({
          code: 'TABLE_CANNOT_START',
          message:
            table.status === 'OPEN' && table.queue.length === 0
              ? 'Wait for at least one more player.'
              : 'Only the host can start this room.',
        });
      const next = this.opened(table);
      await this.save(next);
      await this.redis.raw().zAdd(this.betweenKey(), [{ score: next.nextAt!, value: table.id }]);
      this.logger.log(`room_started table=${table.id} by=${userId}`);
      await this.broadcast(next);
      return this.view(next);
    });
  }

  /** The table the player sits at (recovery after a restart or reconnect). */
  async mine(userId: string): Promise<KartaTableView | null> {
    const tableId = await this.redis.raw().get(this.userKey(userId));
    const table = tableId ? await this.get(tableId) : null;
    return table && table.status !== 'CLOSED' ? this.view(table) : null;
  }

  async tableIdOfMatch(matchId: string): Promise<string | null> {
    return this.redis.raw().get(this.matchKey(matchId));
  }

  /** Watching: anyone seated at the table that plays this match. */
  async canWatch(matchId: string, userId: string): Promise<boolean> {
    const tableId = await this.tableIdOfMatch(matchId);
    if (!tableId) return false;
    const table = await this.get(tableId);
    return Boolean(table && seatedIds(table).includes(userId));
  }

  /** Every live room of the game with a free seat (open or playing), oldest first. */
  async liveRooms(gameId: string): Promise<KartaTableView[]> {
    return this.listOpen(this.openGameKey(gameId), 50);
  }

  /** Join the back of the queue (before the start or mid-game) while a seat is free. */
  async join(userId: string, tableId: string): Promise<KartaTableView> {
    return this.locked(tableId, async () => {
      const table = await this.require(tableId);
      if (seatedIds(table).includes(userId)) return this.view(table);
      if (table.practice || freeSeats(table) <= 0)
        throw new ConflictException({ code: 'TABLE_FULL', message: 'This table is full.' });
      await this.assertFree(userId, BigInt(table.stakeMinor));

      // A new seat starts at zero, also for someone coming back.
      const { [userId]: _before, ...results } = table.results ?? {};
      void _before;
      let next: KartaTable = { ...table, queue: [...table.queue, userId], results };
      // A full room starts by itself.
      if (next.status === 'OPEN' && freeSeats(next) === 0 && next.queue.length > 0)
        next = this.opened(next);
      await this.save(next);
      if (next.status === 'BETWEEN' && table.status === 'OPEN')
        await this.redis.raw().zAdd(this.betweenKey(), [{ score: next.nextAt!, value: table.id }]);
      await this.leaveLobby(userId);
      this.logger.log(`table_joined table=${table.id} user=${userId}`);
      await this.broadcast(next);
      return this.view(next);
    });
  }

  /**
   * Leave the table. Waiting: out at once, nothing to pay (unmatched side
   * stakes come back). Playing a round: that round is resigned (its stake is
   * lost) and the player is not seated again. Practice: the table closes.
   */
  async leave(userId: string): Promise<void> {
    const tableId = await this.redis.raw().get(this.userKey(userId));
    if (!tableId) return;
    let resign: { matchId: string; userId: string } | null = null;
    await this.locked(tableId, async () => {
      const table = await this.get(tableId);
      if (!table || !seatedIds(table).includes(userId)) {
        await this.redis.raw().del(this.userKey(userId));
        return;
      }
      if (table.practice) {
        // End a round in play quickly (the person's, or the bots' own), then close.
        if (table.status === 'PLAYING' && table.matchId && table.receiverId)
          resign = {
            matchId: table.matchId,
            userId: inRound(table, userId) ? userId : table.receiverId,
          };
        await this.close(table);
        return;
      }
      await this.sideStakes.withdrawAllOf(table.id, userId);
      if (inRound(table, userId) && table.matchId) {
        resign = { matchId: table.matchId, userId };
        await this.save({ ...table, leaving: [...new Set([...table.leaving, userId])] });
        return;
      }
      const next =
        table.status === 'OPEN' ? leaveOpenRoom(table, userId) : withoutPlayer(table, userId);
      await this.redis.raw().del(this.userKey(userId));
      await this.save(next);
      await this.broadcast(next);
      if (next.status === 'CLOSED') await this.close(next);
    });
    // Outside the lock: the round's end comes back through onRoundFinished.
    const ending = resign as { matchId: string; userId: string } | null;
    if (ending) await this.turnTimer.forfeitAbsent(ending.matchId, ending.userId);
  }

  /**
   * Call a new stake, up or down ("who's in at 100?"). Anyone in the line may
   * call, once per round; everyone else seated answers In or Out. It is
   * decided between rounds: two or more In and it applies, those Out sit out.
   */
  async callStake(userId: string, amountMinor: number): Promise<KartaTableView> {
    const tableId = await this.requireSeat(userId);
    return this.locked(tableId, async () => {
      const table = await this.require(tableId);
      const why = cannotCall(table, userId);
      if (why)
        throw new ConflictException({
          code: why,
          message: CALL_ERRORS[why] ?? 'You cannot call now.',
        });
      const amount = this.validStake(amountMinor, 'TABLE_STAKE_INVALID');
      if (amount === BigInt(table.stakeMinor))
        throw new BadRequestException({
          code: 'TABLE_STAKE_INVALID',
          message: 'That is already the stake.',
        });
      await this.assertBalance(userId, amount);
      const now = Date.now();
      const next: KartaTable = {
        ...table,
        call: {
          amountMinor: amount.toString(),
          byUserId: userId,
          answers: {},
          endsAt: now + CALL_ANSWER_MS,
        },
        lastCall: null,
        callRounds: { ...(table.callRounds ?? {}), [userId]: table.round },
      };
      await this.save(next);
      this.logger.log(`table_call table=${table.id} by=${userId} stake=${amount}`);
      await this.broadcast(next);
      return this.view(next);
    });
  }

  /** In (at the called stake) or Out (sit out if it passes). Changing one's mind is fine until it is decided. */
  async answerCall(userId: string, answer: KartaCallAnswer): Promise<KartaTableView> {
    const tableId = await this.requireSeat(userId);
    return this.locked(tableId, async () => {
      const table = await this.require(tableId);
      const call = table.call;
      if (!call || call.byUserId === userId || !seatedIds(table).includes(userId))
        throw new ConflictException({ code: 'TABLE_NO_CALL', message: 'Nothing to answer.' });
      if (answer === 'IN') await this.assertBalance(userId, BigInt(call.amountMinor));
      let next: KartaTable = {
        ...table,
        call: { ...call, answers: { ...call.answers, [userId]: answer } },
      };
      // Between rounds, the last answer decides it at once.
      if (callDue(next, Date.now())) next = await this.decideCall(next);
      await this.save(next);
      await this.broadcast(next);
      return this.view(next);
    });
  }

  /** Keep my seat but leave the line (free); "I'm in" brings me back. */
  async sitOut(userId: string): Promise<KartaTableView> {
    const tableId = await this.requireSeat(userId);
    return this.locked(tableId, async () => {
      const table = await this.require(tableId);
      const next = sitOut(table, userId);
      if (typeof next === 'string')
        throw new ConflictException({
          code: next,
          message: CALL_ERRORS[next] ?? 'You cannot sit out now.',
        });
      const resumed = await this.resumeIfAnswered(next);
      await this.save(resumed);
      this.logger.log(`table_sit_out table=${table.id} user=${userId}`);
      await this.broadcast(resumed);
      return this.view(resumed);
    });
  }

  /** Back in the line (at its back), at the current stake. */
  async sitIn(userId: string): Promise<KartaTableView> {
    const tableId = await this.requireSeat(userId);
    return this.locked(tableId, async () => {
      const table = await this.require(tableId);
      await this.assertBalance(userId, BigInt(table.stakeMinor));
      const next = sitIn(table, userId);
      await this.save(next);
      this.logger.log(`table_sit_in table=${table.id} user=${userId}`);
      await this.broadcast(next);
      return this.view(next);
    });
  }

  /** The stakes of the next round (between rounds) or of the round in play. */
  async stakes(
    userId: string,
  ): Promise<{ tableId: string; round: number; stakes: KartaSideStakeView[] }> {
    const tableId = await this.requireSeat(userId);
    const table = await this.require(tableId);
    const round = table.status === 'PLAYING' ? table.round : stakeRound(table);
    return { tableId, round, stakes: await this.sideStakes.forRound(tableId, round) };
  }

  /** Back a player of the next round; the next round waits a little for a match. */
  async offerSideStake(userId: string, backedId: string, amountMinor: number): Promise<void> {
    const tableId = await this.requireSeat(userId);
    await this.locked(tableId, async () => {
      const table = await this.require(tableId);
      await this.sideStakes.offer(table, userId, backedId, BigInt(amountMinor));
      const next = this.held(table);
      await this.save(next);
      await this.broadcast(next);
      await this.publishStakes(next);
    });
  }

  async takeSideStake(userId: string, stakeId: string): Promise<void> {
    const tableId = await this.requireSeat(userId);
    await this.locked(tableId, async () => {
      const table = await this.require(tableId);
      await this.sideStakes.take(table, userId, stakeId);
      const next = await this.resumeIfAnswered(table);
      await this.save(next);
      await this.broadcast(next);
      await this.publishStakes(next);
    });
  }

  async withdrawSideStake(userId: string, stakeId: string): Promise<void> {
    const tableId = await this.requireSeat(userId);
    await this.locked(tableId, async () => {
      const table = await this.require(tableId);
      await this.sideStakes.withdraw(table.id, userId, stakeId);
      const next = await this.resumeIfAnswered(table);
      await this.save(next);
      await this.broadcast(next);
      await this.publishStakes(next);
    });
  }

  /** A round's match ended: pay it (idempotent), pay its side stakes, rotate the seats, pause. */
  async onRoundFinished(state: KartaMatchRuntimeState): Promise<void> {
    const matchId = state.game.matchId;
    const tableId = await this.tableIdOfMatch(matchId);
    if (!tableId) return;
    const [winnerId, loserId] = state.game.winnerOrder;
    await this.ensureSettled(matchId, state.game.winnerOrder);
    const settled = await this.prisma.matchSettlement.findUnique({
      where: { matchId },
      select: { payoutAmountMinor: true },
    });

    await this.locked(tableId, async () => {
      const table = await this.get(tableId);
      if (!table || table.matchId !== matchId || table.status !== 'PLAYING') return; // done already
      if (!table.practice)
        await this.sideStakes.settleMatch(
          matchId,
          [winnerId, loserId],
          winnerId,
          table.platformFeeBps,
        );
      const leaving =
        state.game.finishReason === 'RESIGN' ? [...table.leaving, loserId] : table.leaving;
      const rotated = afterRound(
        { ...table, leaving },
        winnerId,
        loserId,
        (settled?.payoutAmountMinor ?? 0n).toString(),
        Date.now(),
        this.pauseOf(table),
      );
      // Room results: what this round (and its side stakes) did to each wallet.
      const counted = settled
        ? withRoundResult(
            rotated,
            { winnerId, loserId, payoutMinor: settled.payoutAmountMinor },
            await this.sideStakes.resultsOf(matchId),
          )
        : rotated;
      const now = Date.now();
      const call = rotated.call
        ? { ...rotated.call, endsAt: Math.max(rotated.call.endsAt, now + CALL_AFTER_ROUND_MS) }
        : null;
      const next: KartaTable = { ...counted, call, holdUntil: null, gapStartedAt: now };
      if (leaving.includes(loserId)) await this.redis.raw().del(this.userKey(loserId));
      await this.save(next);
      await this.redis.raw().zAdd(this.betweenKey(), [{ score: next.nextAt!, value: table.id }]);
      this.logger.log(`table_round_won table=${table.id} round=${table.round} winner=${winnerId}`);
      await this.broadcast(next);
      if (!table.practice) await this.publishStakes(table, table.round);
    });
  }

  /** Start every table whose pause is over. Runs every second on each server. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = await this.redis.raw().zRangeByScore(this.betweenKey(), 0, Date.now(), {
        LIMIT: { offset: 0, count: 20 },
      });
      for (const tableId of due) {
        await this.startNextRound(tableId).catch((error: Error) =>
          this.logger.warn(`table_next_round_failed table=${tableId} ${error.message}`),
        );
      }
      if (++this.ticks % RECOVER_EVERY_TICKS === 0) {
        await this.recoverCancelledRounds();
        await this.sideStakes
          .sweep(async (id) => (await this.get(id))?.platformFeeBps ?? 0)
          .catch((error: Error) => this.logger.warn(`side_stake_sweep_failed ${error.message}`));
      }
    } finally {
      this.ticking = false;
    }
  }

  /**
   * A round whose match was cancelled before anyone played (e.g. a player
   * never opened it; the stakes were refunded) is played again: same seats,
   * after the usual pause, which also drops anyone no longer connected.
   */
  private async recoverCancelledRounds(): Promise<void> {
    const ids = await this.redis.raw().zRange(this.playingKey(), 0, 49);
    for (const tableId of ids) {
      const table = await this.get(tableId);
      if (!table || table.status !== 'PLAYING' || !table.matchId) {
        await this.redis.raw().zRem(this.playingKey(), tableId);
        continue;
      }
      const match = await this.prisma.match.findUnique({
        where: { id: table.matchId },
        select: { status: true },
      });
      if (match?.status !== MatchStatus.CANCELLED && match?.status !== MatchStatus.ABORTED)
        continue;
      await this.sideStakes.returnMatch(table.matchId);
      await this.locked(tableId, async () => {
        const current = await this.get(tableId);
        if (!current || current.matchId !== table.matchId || current.status !== 'PLAYING') return;
        const next: KartaTable = {
          ...current,
          receiverId: null,
          queue: current.receiverId ? [current.receiverId, ...current.queue] : current.queue,
          round: current.round - 1, // the next round takes its number again
          matchId: null,
          status: 'BETWEEN',
          nextAt: Date.now() + ROUND_PAUSE_MS,
          holdUntil: null,
          gapStartedAt: Date.now(),
        };
        await this.save(next);
        await this.redis.raw().zAdd(this.betweenKey(), [{ score: next.nextAt!, value: tableId }]);
        this.logger.warn(`table_round_cancelled table=${tableId} match=${table.matchId}`);
        await this.broadcast(next);
      });
    }
  }

  /** Seat the next round and create its match (stakes locked). */
  async startNextRound(tableId: string): Promise<void> {
    await this.locked(tableId, async () => {
      const table = await this.get(tableId);
      if (!table || table.status !== 'BETWEEN' || (table.nextAt ?? 0) > Date.now()) {
        if (!table || table.status !== 'BETWEEN')
          await this.redis.raw().zRem(this.betweenKey(), tableId);
        return;
      }
      // A stake call is decided first (between rounds): show who is in, then play.
      if (table.call) {
        if (!callDue(table, Date.now())) return;
        const decided = await this.decideCall(table);
        await this.save(decided);
        await this.broadcast(decided);
        return;
      }
      // Stop until agreement: wait for answers, but never past the hold.
      if (Date.now() < (table.holdUntil ?? 0) && (await this.pending(table))) return;

      const stake = BigInt(table.stakeMinor);
      const now = Date.now();
      const reasons = new Map<string, string>();
      let current = table;
      // Sitting out to top up: back in the line once the balance covers the
      // stake; removed when the time is up (or when gone).
      for (const [userId, until] of Object.entries(table.topUpUntil ?? {})) {
        const reason = await this.cannotPlay(table, userId, stake);
        if (!reason) current = sitIn(current, userId);
        else if (reason !== 'INSUFFICIENT_BALANCE' || until <= now) reasons.set(userId, reason);
      }
      // Who can play the next round: connected, able to cover the stake, free.
      // Short of the stake: sit out and keep the seat a while to top up.
      for (const userId of [current.starterId, ...current.queue]) {
        const reason = await this.cannotPlay(current, userId, stake);
        if (reason !== 'INSUFFICIENT_BALANCE') {
          if (reason) reasons.set(userId, reason);
          continue;
        }
        const benched = benchForBalance(current, userId, now + TOP_UP_GRACE_MS);
        if (benched.status === 'CLOSED') reasons.set(userId, reason);
        else current = benched;
      }
      // Sitting out keeps a seat only while connected.
      for (const userId of current.bench ?? [])
        if (!reasons.has(userId) && !(await this.presence.isOnline(userId)))
          reasons.set(userId, 'OFFLINE');
      const seats =
        current.status === 'BETWEEN' ? nextRoundSeats(current, (id) => !reasons.has(id)) : null;
      for (const [userId, reason] of reasons) {
        await this.redis.raw().del(this.userKey(userId));
        this.publisher.publishUser(userId, 'karta:table:removed', { tableId, reason });
      }
      if (!seats || (table.practice && reasons.has(table.hostId ?? ''))) {
        // Others sit out: the room waits for someone to come back in or join.
        let rest = waitIfShort(current);
        for (const userId of reasons.keys()) rest = withoutPlayer(rest, userId);
        if (!table.practice && rest.status === 'OPEN') {
          await this.save(rest);
          await this.redis.raw().zRem(this.betweenKey(), tableId);
          this.logger.log(`table_waiting table=${table.id}`);
          await this.broadcast(rest);
          return;
        }
        await this.close({ ...current, queue: current.queue.filter((id) => !reasons.has(id)) });
        return;
      }
      const bench = (current.bench ?? []).filter((id) => !reasons.has(id));
      const topUp = Object.entries(current.topUpUntil ?? {}).filter(([id]) => bench.includes(id));

      const round = table.round + 1;
      const matchmakingKey = `karta-table:${table.id}:${round}`;
      const match = table.practice
        ? await this.createPracticeRound(table, [seats.starterId, seats.receiverId], matchmakingKey)
        : ((await this.matchCreation.createSecuredMatch({
            gameModeId: table.gameModeId,
            playerIds: [seats.starterId, seats.receiverId],
            matchmakingKey,
            source: 'CHALLENGE',
            stakeAmountMinor: stake,
          })) as MatchSummary);
      if (!table.practice)
        await this.sideStakes.bindRound(table.id, round, match.id, [
          seats.starterId,
          seats.receiverId,
        ]);

      const next: KartaTable = {
        ...current,
        starterId: seats.starterId,
        receiverId: seats.receiverId,
        queue: seats.queue,
        round,
        matchId: match.id,
        status: 'PLAYING',
        nextAt: null,
        bench,
        topUpUntil: topUp.length ? Object.fromEntries(topUp) : undefined,
        lastCall: null,
        holdUntil: null,
        gapStartedAt: null,
      };
      await this.save(next);
      await this.redis.raw().set(this.matchKey(match.id), table.id, { EX: TABLE_TTL_SECONDS });
      await this.redis.raw().zRem(this.betweenKey(), tableId);
      if (!table.practice)
        for (const userId of [seats.starterId, seats.receiverId])
          this.publisher.publishUser(userId, 'match:ready', { match }, match.id);
      this.logger.log(`table_round_started table=${table.id} round=${round} match=${match.id}`);
      await this.broadcast(next);
      if (!table.practice) await this.publishStakes(next, round);
    });
  }

  /** OPEN → the gap before round 1 (stakes can be offered on its pair). */
  private opened(table: KartaTable): KartaTable {
    const now = Date.now();
    return {
      ...table,
      status: 'BETWEEN',
      nextAt: now + this.pauseOf(table, true),
      holdUntil: null,
      gapStartedAt: now,
    };
  }

  /** How long the gap before the next round lasts when nothing is pending. */
  private pauseOf(table: KartaTable, first = false): number {
    if (table.practice) return PRACTICE_PAUSE_MS;
    const canStake = seatedIds(table).length >= 3;
    return canStake ? STAKE_WINDOW_MS : first ? RESUME_MS : ROUND_PAUSE_MS;
  }

  /** Something is waiting for an answer: hold the gap (bounded). */
  private held(table: KartaTable): KartaTable {
    if (table.status !== 'BETWEEN') return table;
    const now = Date.now();
    const cap = (table.gapStartedAt ?? now) + MAX_GAP_MS;
    return { ...table, holdUntil: Math.min(now + HOLD_MS, cap) };
  }

  /** The last open question was answered: start soon. */
  private async resumeIfAnswered(table: KartaTable): Promise<KartaTable> {
    if (table.status !== 'BETWEEN' || (await this.pending(table))) return table;
    const nextAt = Math.max(table.nextAt ?? 0, Date.now() + RESUME_MS);
    await this.redis.raw().zAdd(this.betweenKey(), [{ score: nextAt, value: table.id }]);
    return { ...table, nextAt, holdUntil: null };
  }

  /** Decide the open call; the next round starts a moment later. */
  private async decideCall(table: KartaTable): Promise<KartaTable> {
    const decided = resolveCall(table);
    const nextAt = Math.max(table.nextAt ?? 0, Date.now() + CALL_RESULT_MS);
    await this.redis.raw().zAdd(this.betweenKey(), [{ score: nextAt, value: table.id }]);
    const result = decided.lastCall;
    this.logger.log(
      `table_call_${result?.passed ? 'passed' : 'failed'} table=${table.id} stake=${decided.stakeMinor} in=${result?.inIds.length ?? 0}`,
    );
    return { ...decided, nextAt, holdUntil: null };
  }

  private async pending(table: KartaTable): Promise<boolean> {
    if (table.call) return true;
    return !table.practice && this.sideStakes.hasOpenOffers(table.id, stakeRound(table));
  }

  private async createPracticeRound(
    table: KartaTable,
    players: [string, string],
    matchmakingKey: string,
  ): Promise<MatchSummary> {
    const match = await createPracticeMatch(this.prisma, {
      playerIds: players,
      mode: { id: table.gameModeId, gameId: table.gameId },
      rulesVersion: KARTA_TABLE_V1,
      tokensToWin: 1,
      matchmakingKey,
    });
    // Bots are always "in the room", so the turn clock starts with the person.
    for (const id of players)
      if (table.botIds?.includes(id)) await this.joins.markJoined(match.id, id);
    // Load the round now: the person may only watch it (two bots), and its
    // bots may act first, so nobody's join can be waited for.
    const state = await this.runtime.getSnapshot(match.id, players[0]);
    for (const listener of this.practiceRoundListeners) listener(state);
    return { id: match.id };
  }

  private async close(table: KartaTable): Promise<void> {
    const closed: KartaTable = { ...table, status: 'CLOSED', matchId: null, receiverId: null };
    for (const userId of seatedIds(table)) {
      await this.redis.raw().del(this.userKey(userId));
      this.publisher.publishUser(userId, 'karta:table:closed', { tableId: table.id });
    }
    await this.redis
      .raw()
      .multi()
      .set(this.tableKey(table.id), JSON.stringify(closed), { EX: 300 })
      .zRem(this.openGameKey(table.gameId), table.id)
      .zRem(this.betweenKey(), table.id)
      .zRem(this.playingKey(), table.id)
      .exec();
    if (!table.practice) {
      await this.sideStakes
        .returnTable(table.id)
        .catch((error: Error) =>
          this.logger.warn(`side_stake_return_failed table=${table.id} ${error.message}`),
        );
      this.publisher.publishLobbyGame(table.gameId, table.gameModeId, 'lobby:table', {
        table: { id: table.id, status: 'CLOSED' },
      });
    }
    this.logger.log(`table_closed table=${table.id}`);
  }

  /** Why [userId] cannot play the next round, or null. */
  private async cannotPlay(
    table: KartaTable,
    userId: string,
    stake: bigint,
  ): Promise<string | null> {
    if (table.botIds?.includes(userId)) return null; // practice bots are always there
    if (!(await this.presence.isOnline(userId))) return 'OFFLINE';
    if (table.practice) return null;
    const wallet = await this.prisma.wallet.findUnique({
      where: { userId },
      select: { availableBalance: true },
    });
    if ((wallet?.availableBalance ?? 0n) < stake) return 'INSUFFICIENT_BALANCE';
    return null;
  }

  /** Not seated at a table, not in a match, able to cover [stake]. */
  private async assertFree(userId: string, stake: bigint): Promise<void> {
    if (await this.redis.raw().exists(this.userKey(userId)))
      throw new ConflictException({ code: 'TABLE_ALREADY_SEATED', message: 'You are at a table.' });
    const committed = await this.prisma.matchParticipant.findFirst({
      where: { userId, match: { status: { in: COMMITTED_MATCH_STATUSES } } },
      select: { matchId: true },
    });
    if (committed)
      throw new ConflictException({
        code: 'LOBBY_ACTIVE_MATCH',
        message: 'Finish your match first.',
      });
    await this.assertBalance(userId, stake);
  }

  private async assertBalance(userId: string, stake: bigint): Promise<void> {
    const wallet = await this.prisma.wallet.findUnique({
      where: { userId },
      select: { availableBalance: true },
    });
    if ((wallet?.availableBalance ?? 0n) < stake)
      throw new ConflictException({
        code: 'INSUFFICIENT_BALANCE_FOR_MATCH',
        message: 'Available wallet balance is below the table stake.',
      });
  }

  /** A room stake: whole birr within the custom-stake limits. */
  private validStake(amountMinor: number, code = 'CUSTOM_STAKE_INVALID'): bigint {
    if (
      !Number.isInteger(amountMinor) ||
      amountMinor % 100 !== 0 ||
      amountMinor < CUSTOM_STAKE_MIN_MINOR ||
      amountMinor > CUSTOM_STAKE_MAX_MINOR
    )
      throw new BadRequestException({
        code,
        message: `Choose a whole amount from ${CUSTOM_STAKE_MIN_MINOR / 100} to ${CUSTOM_STAKE_MAX_MINOR / 100} ETB.`,
      });
    return BigInt(amountMinor);
  }

  /**
   * The hidden mode rooms play on (made once, from Karta's own settings):
   * never listed as a stake, so disabling the old table stakes never stops rooms.
   */
  private async roomMode(): Promise<{ id: string; gameId: string; platformFeeBps: number }> {
    const existing = await this.prisma.gameMode.findUnique({
      where: { code: ROOM_MODE_CODE },
      select: { id: true, gameId: true, platformFeeBps: true, enabled: true },
    });
    if (existing?.enabled) return existing;
    if (existing)
      throw new ConflictException({
        code: 'LOBBY_MODE_DISABLED',
        message: 'Rooms are closed now.',
      });
    const template = await this.prisma.gameMode.findFirst({
      where: { enabled: true, game: { code: 'KARTA', enabled: true } },
      orderBy: { stakeAmountMinor: 'asc' },
      select: { gameId: true, platformFeeBps: true, turnDurationSeconds: true },
    });
    if (!template)
      throw new ConflictException({ code: 'LOBBY_MODE_DISABLED', message: 'Karta is closed now.' });
    return this.prisma.gameMode.upsert({
      where: { code: ROOM_MODE_CODE },
      update: {},
      create: {
        gameId: template.gameId,
        code: ROOM_MODE_CODE,
        name: 'Karta room',
        playerCount: 4,
        stakeAmountMinor: 0n,
        platformFeeBps: template.platformFeeBps,
        turnDurationSeconds: template.turnDurationSeconds,
        rulesVersion: KARTA_TABLE_V1,
        custom: true,
      },
      select: { id: true, gameId: true, platformFeeBps: true },
    });
  }

  /** Sitting at a table takes the player out of the lobby's stake lists. */
  private async leaveLobby(userId: string): Promise<void> {
    const left = await this.lobby.leave(userId);
    if (left.gameModeId)
      this.publisher.publishLobby(left.gameModeId, 'lobby:player_left', { player: { userId } });
  }

  private async listOpen(key: string, limit = 20): Promise<KartaTableView[]> {
    const views: KartaTableView[] = [];
    const ids = await this.redis.raw().zRange(key, 0, limit - 1);
    for (const id of ids) {
      let table = await this.get(id);
      if (table?.status === 'OPEN') table = await this.pruneOpenRoom(table);
      if (table && table.status !== 'CLOSED' && !table.practice && freeSeats(table) > 0)
        views.push(this.forLobby(await this.view(table)));
      else await this.redis.raw().zRem(key, id);
    }
    return views;
  }

  /** People who went away from a room that has not started leave it (it closes when empty). */
  private async pruneOpenRoom(table: KartaTable): Promise<KartaTable | null> {
    const away: string[] = [];
    for (const userId of seatedIds(table))
      if (!(await this.presence.isOnline(userId))) away.push(userId);
    for (const userId of away) await this.leave(userId).catch(() => undefined);
    return away.length ? this.get(table.id) : table;
  }

  /** Settlement normally runs as the match ends; make sure before rotating. */
  private async ensureSettled(matchId: string, winnerOrder: string[]): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const match = await this.prisma.match.findUnique({
        where: { id: matchId },
        select: { status: true },
      });
      if (match?.status === MatchStatus.FINISHED) return;
      try {
        await this.settlement.settleMatchResult(matchId, winnerOrder);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 300)); // the live path is settling it
      }
    }
    throw new Error(`ROUND_NOT_SETTLED ${matchId}`);
  }

  private async view(table: KartaTable): Promise<KartaTableView> {
    const ids = seatedIds(table);
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, fullName: true },
    });
    const { leaving: _leaving, botIds: _bots, callRounds: _calls, ...rest } = table;
    void _leaving;
    void _bots;
    void _calls;
    return {
      ...rest,
      hostId: table.hostId ?? table.starterId,
      practice: Boolean(table.practice),
      holdUntil: table.holdUntil ?? null,
      call: table.call ?? null,
      lastCall: table.lastCall ?? null,
      bench: table.bench ?? [],
      players: ids.map((id) => ({
        userId: id,
        fullName: users.find((user) => user.id === id)?.fullName ?? 'Player',
      })),
      freeSeats: freeSeats(table),
      results: table.practice
        ? undefined
        : Object.fromEntries(
            Object.entries(table.results ?? {}).filter(([userId]) => ids.includes(userId)),
          ),
    };
  }

  /** The lobby lists rooms without how their players are doing. */
  private forLobby(view: KartaTableView): KartaTableView {
    return { ...view, results: undefined, last: null };
  }

  /** Every seated player gets the table; the lobby learns its free seats. */
  private async broadcast(table: KartaTable): Promise<void> {
    const view = await this.view(table);
    for (const userId of seatedIds(table))
      this.publisher.publishUser(userId, 'karta:table:state', view);
    if (table.practice) return;
    this.publisher.publishLobbyGame(table.gameId, table.gameModeId, 'lobby:table', {
      table: this.forLobby(view),
    });
  }

  /** Everyone seated gets the stakes of [round] (default: the next one). */
  private async publishStakes(table: KartaTable, round = stakeRound(table)): Promise<void> {
    const stakes = await this.sideStakes.forRound(table.id, round);
    for (const userId of seatedIds(table))
      this.publisher.publishUser(userId, 'karta:table:stakes', {
        tableId: table.id,
        round,
        stakes,
      });
  }

  private async save(table: KartaTable): Promise<void> {
    const tx = this.redis
      .raw()
      .multi()
      .set(this.tableKey(table.id), JSON.stringify(table), { EX: TABLE_TTL_SECONDS });
    for (const userId of seatedIds(table))
      if (!table.botIds?.includes(userId))
        tx.set(this.userKey(userId), table.id, { EX: TABLE_TTL_SECONDS });
    const listed = !table.practice && freeSeats(table) > 0;
    const score = Date.parse(table.createdAt);
    if (listed) tx.zAdd(this.openGameKey(table.gameId), [{ score, value: table.id }]);
    else tx.zRem(this.openGameKey(table.gameId), table.id);
    if (table.status === 'PLAYING')
      tx.zAdd(this.playingKey(), [{ score: Date.now(), value: table.id }]);
    else tx.zRem(this.playingKey(), table.id);
    await tx.exec();
  }

  private async get(tableId: string): Promise<KartaTable | null> {
    return this.redis.getJson<KartaTable>(this.tableKey(tableId));
  }

  private async require(tableId: string): Promise<KartaTable> {
    const table = await this.get(tableId);
    if (!table || table.status === 'CLOSED')
      throw new NotFoundException({ code: 'TABLE_NOT_FOUND', message: 'This table is closed.' });
    return table;
  }

  private async requireSeat(userId: string): Promise<string> {
    const tableId = await this.redis.raw().get(this.userKey(userId));
    if (!tableId)
      throw new NotFoundException({ code: 'TABLE_NOT_FOUND', message: 'You are not at a table.' });
    return tableId;
  }

  private locked<T>(tableId: string, action: () => Promise<T>): Promise<T> {
    return this.redis.withLock(this.lockKey(tableId), action, undefined, LOCK_WAIT_MS);
  }

  private tableKey(id: string): string {
    return this.redis.key('karta-table', id);
  }
  private lockKey(id: string): string {
    return this.redis.key('lock', 'karta-table', id);
  }
  private userKey(userId: string): string {
    return this.redis.key('karta-table', 'user', userId);
  }
  private matchKey(matchId: string): string {
    return this.redis.key('karta-table', 'match', matchId);
  }
  private openGameKey(gameId: string): string {
    return this.redis.key('karta-table', 'open-game', gameId);
  }
  private betweenKey(): string {
    return this.redis.key('karta-table', 'between');
  }
  private playingKey(): string {
    return this.redis.key('karta-table', 'playing');
  }
}
