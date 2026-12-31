import { KartaTable, seatedIds, upcomingPair } from './karta-table.rules';

/**
 * Side stakes at a Karta room: anyone seated backs one player of the next
 * round for an amount; someone backing the other player matches it; the side
 * that backed the round's winner takes both. Pure, so every rule is easy to
 * test. Money and persistence live in KartaSideStakeService.
 *
 * Offers are made only between rounds (no card of the round is turned yet),
 * so nobody can stake after seeing cards.
 */
export type KartaSideStakeStatus = 'OFFERED' | 'MATCHED' | 'SETTLED' | 'RETURNED';

export type KartaSideStakeView = {
  id: string;
  tableId: string;
  round: number;
  starterId: string;
  receiverId: string;
  backerId: string;
  backedId: string;
  takerId: string | null;
  amountMinor: string;
  status: KartaSideStakeStatus;
  winnerId: string | null;
  /** Settled: what the winning side was paid. */
  payoutMinor?: string | null;
};

/** Smallest side stake (5 ETB) and the cap relative to the table stake. */
export const SIDE_STAKE_MIN_MINOR = 500n;
export const SIDE_STAKE_TABLE_MULTIPLE = 10n;
export const SIDE_STAKE_MAX_MINOR = 1_000_000n;

export class SideStakeRuleError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The round the next offers are for: the one about to start. */
export const stakeRound = (table: KartaTable): number => table.round + 1;

/** Largest side stake at this table: 10 × its stake, never above 10,000 ETB. */
export function sideStakeCap(table: KartaTable): bigint {
  const byTable = BigInt(table.stakeMinor) * SIDE_STAKE_TABLE_MULTIPLE;
  return byTable < SIDE_STAKE_MAX_MINOR ? byTable : SIDE_STAKE_MAX_MINOR;
}

/** Throws why [userId] may not offer [amount] on [backedId] now; returns the pair. */
export function assertCanOffer(
  table: KartaTable,
  userId: string,
  backedId: string,
  amount: bigint,
  myOpenOffers: number,
): { starterId: string; receiverId: string } {
  if (table.practice)
    throw new SideStakeRuleError('SIDE_STAKE_NOT_HERE', 'Practice rooms have no stakes.');
  const pair = table.status === 'BETWEEN' ? upcomingPair(table) : null;
  if (!pair)
    throw new SideStakeRuleError(
      'SIDE_STAKE_CLOSED',
      'Stakes open between rounds, before any card is turned.',
    );
  if (!seatedIds(table).includes(userId))
    throw new SideStakeRuleError('SIDE_STAKE_NOT_SEATED', 'Sit at the table to stake.');
  if (backedId !== pair.starterId && backedId !== pair.receiverId)
    throw new SideStakeRuleError('SIDE_STAKE_PLAYER', 'Back one of the two players of the round.');
  if (amount % 100n !== 0n || amount < SIDE_STAKE_MIN_MINOR || amount > sideStakeCap(table))
    throw new SideStakeRuleError(
      'SIDE_STAKE_AMOUNT',
      `Choose a whole amount from ${SIDE_STAKE_MIN_MINOR / 100n} to ${sideStakeCap(table) / 100n} ETB.`,
    );
  if (myOpenOffers > 0)
    throw new SideStakeRuleError('SIDE_STAKE_ONE_OFFER', 'You already have an open offer.');
  return pair;
}

/**
 * Throws why [userId] may not match [stake] now. The taker backs the other
 * player: never the offerer, and never the player the offer backs.
 */
export function assertCanTake(
  table: KartaTable,
  userId: string,
  stake: Pick<
    KartaSideStakeView,
    'round' | 'starterId' | 'receiverId' | 'backerId' | 'backedId' | 'status'
  >,
): void {
  if (stake.status !== 'OFFERED')
    throw new SideStakeRuleError('SIDE_STAKE_GONE', 'This offer is no longer open.');
  const pair = table.status === 'BETWEEN' ? upcomingPair(table) : null;
  if (
    !pair ||
    stake.round !== stakeRound(table) ||
    pair.starterId !== stake.starterId ||
    pair.receiverId !== stake.receiverId
  )
    throw new SideStakeRuleError('SIDE_STAKE_CLOSED', 'This round has started.');
  if (!seatedIds(table).includes(userId))
    throw new SideStakeRuleError('SIDE_STAKE_NOT_SEATED', 'Sit at the table to stake.');
  if (userId === stake.backerId || userId === stake.backedId)
    throw new SideStakeRuleError('SIDE_STAKE_SAME_SIDE', 'You are on the same side as this offer.');
}

/** The player the taker backs: the other one of the pair. */
export const opposingPlayer = (
  stake: Pick<KartaSideStakeView, 'starterId' | 'receiverId' | 'backedId'>,
): string => (stake.backedId === stake.starterId ? stake.receiverId : stake.starterId);

/**
 * How a matched stake ends: who gets paid (the backer if their player won,
 * else the taker) and how much after the table's fee. A round between other
 * players than the stake's pair is not a result: the stake is returned.
 */
export function sideStakeOutcome(
  stake: Pick<
    KartaSideStakeView,
    'starterId' | 'receiverId' | 'backerId' | 'backedId' | 'takerId' | 'amountMinor'
  >,
  roundPlayers: [string, string],
  winnerId: string,
  feeBps: number,
): { payeeId: string; payoutMinor: bigint; feeMinor: bigint } | null {
  const samePair =
    roundPlayers.includes(stake.starterId) && roundPlayers.includes(stake.receiverId);
  if (!stake.takerId || !samePair || !roundPlayers.includes(winnerId)) return null;
  const pot = BigInt(stake.amountMinor) * 2n;
  const feeMinor = (pot * BigInt(feeBps)) / 10_000n;
  return {
    payeeId: winnerId === stake.backedId ? stake.backerId : stake.takerId,
    payoutMinor: pot - feeMinor,
    feeMinor,
  };
}
