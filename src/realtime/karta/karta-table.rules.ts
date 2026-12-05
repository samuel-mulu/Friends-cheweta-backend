/**
 * Karta queue table: who sits where. Pure, so every rule is easy to test.
 *
 * A table seats a starter (deals), a receiver (calls the rank) and a queue of
 * players waiting their turn: at most `maxSeats` in all (2–4). Each round is
 * a 1v1 Karta match between the starter and the receiver that pays at once.
 * The round winner is the next starter; the loser goes to the back of the
 * queue; the first player in the queue is the next receiver.
 *
 *   A starts, B receives, queue C D.  B wins → B starts, C receives, queue D A.
 */
/**
 * OPEN: made by a player, waiting for others (no round yet); its host starts
 * it. BETWEEN: the gap before the next round (stake changes and side stakes
 * are settled here). PLAYING: a round is in play.
 */
export type KartaTableStatus = 'OPEN' | 'PLAYING' | 'BETWEEN' | 'CLOSED';

export type KartaTable = {
  id: string;
  gameId: string;
  gameModeId: string;
  /** Stake per round (minor units, as text); the two players may raise it. */
  stakeMinor: string;
  platformFeeBps: number;
  maxSeats: number;
  starterId: string;
  /** The current round's other player; null between rounds. */
  receiverId: string | null;
  /** Waiting players, next receiver first. */
  queue: string[];
  round: number;
  /** The current round's match; null between rounds. */
  matchId: string | null;
  status: KartaTableStatus;
  /** BETWEEN: when the next round starts (ms). */
  nextAt: number | null;
  /**
   * A new stake (up or down) one of the two players asked for, waiting for
   * the other's answer; it applies from the next round.
   */
  stakeChange?: { amountMinor: string; byUserId: string } | null;
  /** Who made the room; only they can start it (passed on if they leave first). */
  hostId?: string;
  /** Free practice against bots: no stakes, no side stakes. */
  practice?: boolean;
  /** BETWEEN: the gap may wait for answers until this time (ms), never longer. */
  holdUntil?: number | null;
  /** BETWEEN: when the gap began (the hold never goes past a fixed cap from here). */
  gapStartedAt?: number | null;
  /** Practice: the bots at the table (always present, never pay). */
  botIds?: string[];
  /** The last round's result, shown to everyone between rounds. */
  last: { round: number; winnerId: string; loserId: string; payoutMinor: string } | null;
  /** Players of the round in play who left the table (dropped when it ends). */
  leaving: string[];
  createdAt: string;
};

/** Everyone seated, in turn order: starter, receiver, then the queue. */
export const seatedIds = (table: KartaTable): string[] => [
  table.starterId,
  ...(table.receiverId ? [table.receiverId] : []),
  ...table.queue,
];

export const freeSeats = (table: KartaTable): number =>
  table.status === 'CLOSED' ? 0 : table.maxSeats - seatedIds(table).length;

/** The two players of the round in play (they alone may raise the stake). */
export const inRound = (table: KartaTable, userId: string): boolean =>
  table.status === 'PLAYING' && (table.starterId === userId || table.receiverId === userId);

/**
 * After a round: the winner starts next, the loser goes to the back of the
 * queue (unless they left the table). The receiver is picked when the next
 * round starts (see [nextRoundSeats]).
 */
export function afterRound(
  table: KartaTable,
  winnerId: string,
  loserId: string,
  payoutMinor: string,
  nowMs: number,
  pauseMs: number,
): KartaTable {
  const leftTable = table.leaving.includes(loserId);
  return {
    ...table,
    starterId: winnerId,
    receiverId: null,
    queue: [...table.queue.filter((id) => id !== loserId), ...(leftTable ? [] : [loserId])],
    matchId: null,
    status: 'BETWEEN',
    nextAt: nowMs + pauseMs,
    leaving: [],
    last: { round: table.round, winnerId, loserId, payoutMinor },
  };
}

/**
 * The next round's seats from everyone still able to play ([canPlay]): the
 * starter stays if they can, else the first in the queue takes over; the next
 * in the queue receives. Null when fewer than two can play (the table closes).
 */
export function nextRoundSeats(
  table: KartaTable,
  canPlay: (userId: string) => boolean,
): { starterId: string; receiverId: string; queue: string[]; dropped: string[] } | null {
  const order = [table.starterId, ...table.queue];
  const staying = order.filter(canPlay);
  const dropped = order.filter((id) => !staying.includes(id));
  if (staying.length < 2) return null;
  const [starterId, receiverId, ...queue] = staying;
  return { starterId, receiverId, queue, dropped };
}

/** Someone leaves while not playing a round: out of the seats at once. */
export function withoutPlayer(table: KartaTable, userId: string): KartaTable {
  if (table.starterId !== userId) {
    return { ...table, queue: table.queue.filter((id) => id !== userId) };
  }
  // The starter left between rounds: the first in the queue starts.
  const [next, ...rest] = table.queue;
  return next ? { ...table, starterId: next, queue: rest } : { ...table, status: 'CLOSED' };
}

/** The two players of the next round while BETWEEN (or of the first one while OPEN). */
export function upcomingPair(table: KartaTable): { starterId: string; receiverId: string } | null {
  if (table.status === 'PLAYING' && table.receiverId)
    return { starterId: table.starterId, receiverId: table.receiverId };
  if (table.status !== 'BETWEEN' && table.status !== 'OPEN') return null;
  const receiverId = table.queue[0];
  return receiverId ? { starterId: table.starterId, receiverId } : null;
}

/**
 * Who may ask for a new stake: the two playing a round, or between rounds
 * the two who play next. Practice tables have no stake.
 */
export function canProposeStake(table: KartaTable, userId: string): boolean {
  if (table.practice) return false;
  const pair = upcomingPair(table);
  if (table.status !== 'PLAYING' && table.status !== 'BETWEEN') return false;
  return Boolean(pair && (pair.starterId === userId || pair.receiverId === userId));
}

/** The host starts an open room once someone has joined them. */
export const canStart = (table: KartaTable, userId: string): boolean =>
  table.status === 'OPEN' && (table.hostId ?? table.starterId) === userId && table.queue.length >= 1;

/** Someone leaves an open room: out at once; the host role passes on. */
export function leaveOpenRoom(table: KartaTable, userId: string): KartaTable {
  const next = withoutPlayer(table, userId);
  if (next.status === 'CLOSED') return next;
  const hostId = (table.hostId ?? table.starterId) === userId ? next.starterId : table.hostId;
  return { ...next, hostId };
}
