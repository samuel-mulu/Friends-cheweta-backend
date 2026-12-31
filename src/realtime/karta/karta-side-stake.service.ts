import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import {
  KartaSideStakeStatus,
  MatchStatus,
  WalletTransactionType,
} from '../../generated/prisma/enums';
import { PrismaService } from '../../prisma/prisma.service';
import { WalletService } from '../../wallet/wallet.service';
import {
  KartaSideStakeView,
  SideStakeRuleError,
  assertCanOffer,
  assertCanTake,
  sideStakeOutcome,
  stakeRound,
} from './karta-side-stakes';
import { KartaTable } from './karta-table.rules';

type StakeRow = {
  id: string;
  tableId: string;
  round: number;
  matchId: string | null;
  starterId: string;
  receiverId: string;
  backerId: string;
  backedId: string;
  takerId: string | null;
  amountMinor: bigint;
  status: KartaSideStakeStatus;
  winnerId: string | null;
  payoutMinor: bigint | null;
  createdAt: Date;
};

/** Open money at a table: offered (backer locked) or matched (both locked). */
const OPEN: KartaSideStakeStatus[] = [KartaSideStakeStatus.OFFERED, KartaSideStakeStatus.MATCHED];
const REFERENCE_TYPE = 'KARTA_SIDE_STAKE';
/** Stakes left open this long (their table is gone) are returned by the sweep. */
const STALE_MS = 15 * 60 * 1000;

/**
 * Side stakes at Karta rooms: money and persistence. The rules are in
 * karta-side-stakes.ts; the table service calls these under the table's lock.
 *
 * Every change is one PostgreSQL transaction: a guarded status update
 * (`updateMany where status = expected`, so a retry, a double tap or a second
 * server changes nothing twice) plus the wallet writes, whose idempotency
 * keys (`karta-stake:{id}:{step}:{user}`) make a repeated step a no-op.
 */
@Injectable()
export class KartaSideStakeService {
  private readonly logger = new Logger(KartaSideStakeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly wallet: WalletService,
  ) {}

  /** Every stake of this round (open and closed), oldest first. */
  async forRound(tableId: string, round: number): Promise<KartaSideStakeView[]> {
    const rows = await this.prisma.kartaSideStake.findMany({
      where: { tableId, round },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(toView);
  }

  /** Offers of the next round still waiting for someone to match them. */
  async hasOpenOffers(tableId: string, round: number): Promise<boolean> {
    const count = await this.prisma.kartaSideStake.count({
      where: { tableId, round, status: KartaSideStakeStatus.OFFERED },
    });
    return count > 0;
  }

  /** Back [backedId] for [amount] in the next round; the amount is locked. */
  async offer(
    table: KartaTable,
    userId: string,
    backedId: string,
    amount: bigint,
  ): Promise<KartaSideStakeView> {
    const round = stakeRound(table);
    const mine = await this.prisma.kartaSideStake.count({
      where: { tableId: table.id, round, backerId: userId, status: KartaSideStakeStatus.OFFERED },
    });
    const pair = rule(() => assertCanOffer(table, userId, backedId, amount, mine));
    const row = await this.prisma.$transaction(async (tx) => {
      const created = await tx.kartaSideStake.create({
        data: {
          tableId: table.id,
          round,
          starterId: pair.starterId,
          receiverId: pair.receiverId,
          backerId: userId,
          backedId,
          amountMinor: amount,
        },
      });
      await this.wallet.lockFundsInTransaction(tx, {
        userId,
        amountMinor: amount,
        type: WalletTransactionType.SIDE_STAKE_LOCK,
        idempotencyKey: `karta-stake:${created.id}:lock:${userId}`,
        referenceType: REFERENCE_TYPE,
        referenceId: created.id,
      });
      return created;
    });
    this.logger.log(`side_stake_offered table=${table.id} stake=${row.id} amount=${amount}`);
    return toView(row);
  }

  /** Match an offer by backing the other player; only one taker ever wins. */
  async take(table: KartaTable, userId: string, stakeId: string): Promise<KartaSideStakeView> {
    const stake = await this.prisma.kartaSideStake.findUnique({ where: { id: stakeId } });
    if (!stake || stake.tableId !== table.id)
      throw new ConflictException({ code: 'SIDE_STAKE_GONE', message: 'This offer is gone.' });
    rule(() => assertCanTake(table, userId, toView(stake)));
    const row = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.kartaSideStake.updateMany({
        where: { id: stakeId, status: KartaSideStakeStatus.OFFERED, takerId: null },
        data: { status: KartaSideStakeStatus.MATCHED, takerId: userId },
      });
      if (claimed.count !== 1)
        throw new ConflictException({
          code: 'SIDE_STAKE_GONE',
          message: 'Someone matched it first.',
        });
      await this.wallet.lockFundsInTransaction(tx, {
        userId,
        amountMinor: stake.amountMinor,
        type: WalletTransactionType.SIDE_STAKE_LOCK,
        idempotencyKey: `karta-stake:${stakeId}:lock:${userId}`,
        referenceType: REFERENCE_TYPE,
        referenceId: stakeId,
      });
      return tx.kartaSideStake.findUniqueOrThrow({ where: { id: stakeId } });
    });
    this.logger.log(`side_stake_matched table=${table.id} stake=${stakeId}`);
    return toView(row);
  }

  /** The backer takes back an offer nobody has matched yet. */
  async withdraw(tableId: string, userId: string, stakeId: string): Promise<void> {
    const stake = await this.prisma.kartaSideStake.findUnique({ where: { id: stakeId } });
    if (
      !stake ||
      stake.tableId !== tableId ||
      stake.backerId !== userId ||
      stake.status !== KartaSideStakeStatus.OFFERED
    )
      throw new ConflictException({
        code: 'SIDE_STAKE_GONE',
        message: 'This offer can no longer be withdrawn.',
      });
    await this.returnStake(stake, KartaSideStakeStatus.OFFERED);
  }

  /** A player left the table: their unmatched offers go back to them. */
  async withdrawAllOf(tableId: string, userId: string): Promise<void> {
    const rows = await this.prisma.kartaSideStake.findMany({
      where: { tableId, backerId: userId, status: KartaSideStakeStatus.OFFERED },
    });
    for (const row of rows) await this.returnStake(row, KartaSideStakeStatus.OFFERED);
  }

  /**
   * The round starts between [players]: unmatched offers are returned, and
   * matched stakes on a different pair (someone was dropped) too; the rest
   * now belong to [matchId].
   */
  async bindRound(
    tableId: string,
    round: number,
    matchId: string,
    players: [string, string],
  ): Promise<void> {
    const rows = await this.prisma.kartaSideStake.findMany({
      where: { tableId, round, status: { in: OPEN } },
    });
    for (const row of rows) {
      const samePair = players.includes(row.starterId) && players.includes(row.receiverId);
      if (row.status === KartaSideStakeStatus.OFFERED || !samePair) {
        await this.returnStake(row, row.status);
      } else if (row.matchId !== matchId) {
        await this.prisma.kartaSideStake.updateMany({
          where: { id: row.id, status: KartaSideStakeStatus.MATCHED },
          data: { matchId },
        });
      }
    }
  }

  /** The round's match ended: the winning side of every matched stake is paid. */
  async settleMatch(
    matchId: string,
    players: [string, string],
    winnerId: string,
    feeBps: number,
  ): Promise<KartaSideStakeView[]> {
    const rows = await this.prisma.kartaSideStake.findMany({
      where: { matchId, status: KartaSideStakeStatus.MATCHED },
    });
    const settled: KartaSideStakeView[] = [];
    for (const row of rows) {
      const outcome = sideStakeOutcome(toView(row), players, winnerId, feeBps);
      if (!outcome) {
        await this.returnStake(row, KartaSideStakeStatus.MATCHED);
        continue;
      }
      const done = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.kartaSideStake.updateMany({
          where: { id: row.id, status: KartaSideStakeStatus.MATCHED },
          data: {
            status: KartaSideStakeStatus.SETTLED,
            winnerId,
            payoutMinor: outcome.payoutMinor,
            closedAt: new Date(),
          },
        });
        if (claimed.count !== 1) return false; // settled by another server or a retry
        for (const userId of [row.backerId, row.takerId!]) {
          await this.wallet.debitLockedInTransaction(tx, {
            userId,
            amountMinor: row.amountMinor,
            type: WalletTransactionType.SIDE_STAKE_SPEND,
            idempotencyKey: `karta-stake:${row.id}:spend:${userId}`,
            referenceType: REFERENCE_TYPE,
            referenceId: row.id,
          });
        }
        await this.wallet.creditAvailableInTransaction(tx, {
          userId: outcome.payeeId,
          amountMinor: outcome.payoutMinor,
          type: WalletTransactionType.SIDE_STAKE_WIN,
          idempotencyKey: `karta-stake:${row.id}:win:${outcome.payeeId}`,
          referenceType: REFERENCE_TYPE,
          referenceId: row.id,
          metadata: { matchId, feeMinor: outcome.feeMinor.toString() },
        });
        return true;
      });
      if (done) {
        settled.push({
          ...toView(row),
          status: 'SETTLED',
          winnerId,
          payoutMinor: outcome.payoutMinor.toString(),
        });
        this.logger.log(
          `side_stake_settled stake=${row.id} match=${matchId} payee=${outcome.payeeId}`,
        );
      }
    }
    return settled;
  }

  /** What each player gained or lost on the settled side stakes of [matchId]. */
  async resultsOf(matchId: string): Promise<Record<string, bigint>> {
    const rows = await this.prisma.kartaSideStake.findMany({
      where: { matchId, status: KartaSideStakeStatus.SETTLED },
    });
    const results: Record<string, bigint> = {};
    for (const row of rows) {
      if (!row.takerId || row.payoutMinor === null) continue;
      const [payee, payer] =
        row.winnerId === row.backedId ? [row.backerId, row.takerId] : [row.takerId, row.backerId];
      results[payee] = (results[payee] ?? 0n) + row.payoutMinor - row.amountMinor;
      results[payer] = (results[payer] ?? 0n) - row.amountMinor;
    }
    return results;
  }

  /** The round's match was cancelled (nobody played): its stakes go back. */
  async returnMatch(matchId: string): Promise<void> {
    const rows = await this.prisma.kartaSideStake.findMany({
      where: { matchId, status: { in: OPEN } },
    });
    for (const row of rows) await this.returnStake(row, row.status);
  }

  /** The table closed: every open stake goes back. */
  async returnTable(tableId: string): Promise<void> {
    const rows = await this.prisma.kartaSideStake.findMany({
      where: { tableId, status: { in: OPEN } },
    });
    for (const row of rows) await this.returnStake(row, row.status);
  }

  /**
   * Safety net after a crash: stakes whose round finished are settled from
   * its stored result, those whose round was cancelled or never started (the
   * table is gone) are returned. Runs every few seconds on each server.
   */
  async sweep(feeBpsOf: (tableId: string) => Promise<number>): Promise<void> {
    const bound = await this.prisma.kartaSideStake.findMany({
      where: { status: KartaSideStakeStatus.MATCHED, matchId: { not: null } },
      take: 50,
      orderBy: { createdAt: 'asc' },
    });
    for (const row of bound) {
      const match = await this.prisma.match.findUnique({
        where: { id: row.matchId! },
        select: {
          status: true,
          participants: { select: { userId: true } },
          settlement: { select: { winnerUserId: true } },
        },
      });
      if (!match) continue;
      if (match.status === MatchStatus.CANCELLED || match.status === MatchStatus.ABORTED) {
        await this.returnStake(row, KartaSideStakeStatus.MATCHED);
      } else if (match.status === MatchStatus.FINISHED && match.settlement?.winnerUserId) {
        const players = match.participants.map((p) => p.userId) as [string, string];
        await this.settleMatch(
          row.matchId!,
          players,
          match.settlement.winnerUserId,
          await feeBpsOf(row.tableId),
        );
      }
    }
    const stale = await this.prisma.kartaSideStake.findMany({
      where: {
        status: { in: OPEN },
        matchId: null,
        createdAt: { lt: new Date(Date.now() - STALE_MS) },
      },
      take: 50,
    });
    for (const row of stale) await this.returnStake(row, row.status);
  }

  /** Back to the backer (and the taker, if matched). Idempotent. */
  private async returnStake(row: StakeRow, expected: KartaSideStakeStatus): Promise<void> {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const claimed = await tx.kartaSideStake.updateMany({
        where: { id: row.id, status: expected },
        data: { status: KartaSideStakeStatus.RETURNED, closedAt: new Date() },
      });
      if (claimed.count !== 1) return;
      const owners = [
        row.backerId,
        ...(expected === 'MATCHED' && row.takerId ? [row.takerId] : []),
      ];
      for (const userId of owners) {
        await this.wallet.releaseFundsInTransaction(tx, {
          userId,
          amountMinor: row.amountMinor,
          type: WalletTransactionType.SIDE_STAKE_RELEASE,
          idempotencyKey: `karta-stake:${row.id}:release:${userId}`,
          referenceType: REFERENCE_TYPE,
          referenceId: row.id,
        });
      }
    });
  }
}

function toView(row: StakeRow): KartaSideStakeView {
  return {
    id: row.id,
    tableId: row.tableId,
    round: row.round,
    starterId: row.starterId,
    receiverId: row.receiverId,
    backerId: row.backerId,
    backedId: row.backedId,
    takerId: row.takerId,
    amountMinor: row.amountMinor.toString(),
    status: row.status,
    winnerId: row.winnerId,
    payoutMinor: row.payoutMinor?.toString() ?? null,
  };
}

/** Rule failures become the usual `{code, message}` conflict for the app. */
function rule<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof SideStakeRuleError)
      throw new ConflictException({ code: error.code, message: error.message });
    throw error;
  }
}
