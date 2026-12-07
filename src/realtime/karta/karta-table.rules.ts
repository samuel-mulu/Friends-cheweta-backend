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

export type KartaCallAnswer = 'IN' | 'OUT';

/**
 * A stake call ("who's in at 100?"): anyone in the line calls a new stake, up
 * or down; everyone else seated answers In or Out. It is decided between
 * rounds (never during a deal); no answer counts as Out.
 */
export type KartaStakeCall = {
  amountMinor: string;
  byUserId: string;
  answers: Record<string, KartaCallAnswer>;
  /** Answers close at this time (ms); later if a round is still being played. */
  endsAt: number;
};

/** How the last call went, shown until the next round starts. */
export type KartaCallResult = {
  amountMinor: string;
  byUserId: string;
  passed: boolean;
  inIds: string[];
  outIds: string[];
};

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
  /** The open stake call, if any. */
  call?: KartaStakeCall | null;
  /** The last call's result (cleared when the next round starts). */
  lastCall?: KartaCallResult | null;
  /** Seated but sitting out: keep their seat, watch, play nothing, pay nothing. */
  bench?: string[];
  /** The round in which each player last called (one call per player per round). */
  callRounds?: Record<string, number>;
  /** Practice: the bots at the table (always present, never pay). */
  botIds?: string[];
  /** The last round's result, shown to everyone between rounds. */
  last: { round: number; winnerId: string; loserId: string; payoutMinor: string } | null;
  /** Players of the round in play who left the table (dropped when it ends). */
  leaving: string[];
  createdAt: string;
};

/** Everyone in the line, in turn order: starter, receiver, then the queue. */
export const activeIds = (table: KartaTable): string[] => [
  table.starterId,
  ...(table.receiverId ? [table.receiverId] : []),
  ...table.queue,
];

/** Everyone seated: the line, then those sitting out. */
export const seatedIds = (table: KartaTable): string[] => [
  ...activeIds(table),
  ...(table.bench ?? []),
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
  const bench = (table.bench ?? []).filter((id) => id !== userId);
  const call = table.call?.byUserId === userId ? null : (table.call ?? null);
  const base: KartaTable = { ...table, bench, call };
  if (table.starterId !== userId)
    return waitIfShort({ ...base, queue: table.queue.filter((id) => id !== userId) });
  // The starter left between rounds: the first in the queue starts.
  const [next, ...rest] = table.queue;
  if (next) return waitIfShort({ ...base, starterId: next, queue: rest });
  // Only people sitting out are left: the first of them holds the room.
  const [benched, ...others] = bench;
  return benched
    ? waitIfShort({ ...base, starterId: benched, queue: [], bench: others })
    : { ...table, status: 'CLOSED' };
}

/**
 * Fewer than two in the line while others sit out: the room waits like an
 * open room (its starter hosts it) until someone comes back in or joins.
 */
export function waitIfShort(table: KartaTable): KartaTable {
  if (table.status !== 'BETWEEN' || table.queue.length > 0 || !(table.bench ?? []).length)
    return table;
  return {
    ...table,
    status: 'OPEN',
    hostId: table.starterId,
    nextAt: null,
    holdUntil: null,
    gapStartedAt: null,
    call: null,
  };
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
  table.status === 'OPEN' &&
  (table.hostId ?? table.starterId) === userId &&
  table.queue.length >= 1;

/** Someone leaves an open room: out at once; the host role passes on. */
export function leaveOpenRoom(table: KartaTable, userId: string): KartaTable {
  const next = withoutPlayer(table, userId);
  if (next.status === 'CLOSED') return next;
  const hostId = (table.hostId ?? table.starterId) === userId ? next.starterId : table.hostId;
  return { ...next, hostId };
}

/** How long everyone has to answer a call (from the call, or from the end of the round). */
export const CALL_ANSWER_MS = 20_000;
export const CALL_AFTER_ROUND_MS = 10_000;

/** Why [userId] cannot call a stake now (an error code), or null. */
export function cannotCall(table: KartaTable, userId: string): string | null {
  if (table.practice) return 'TABLE_PRACTICE';
  if (table.status !== 'PLAYING' && table.status !== 'BETWEEN') return 'TABLE_NOT_STARTED';
  if (table.call) return 'TABLE_CALL_OPEN';
  if (!activeIds(table).includes(userId)) return 'TABLE_SITTING_OUT';
  if (table.callRounds?.[userId] === table.round) return 'TABLE_CALL_USED';
  return null;
}

/** Everyone who answers the open call: all seated but the caller. */
export const callVoters = (table: KartaTable): string[] =>
  seatedIds(table).filter((id) => id !== table.call?.byUserId);

export const callAnswered = (table: KartaTable): boolean =>
  Boolean(table.call) && callVoters(table).every((id) => table.call!.answers[id]);

/** May the open call be decided now? Only between rounds: all answered, or time is up. */
export const callDue = (table: KartaTable, nowMs: number): boolean =>
  Boolean(table.call) &&
  table.status === 'BETWEEN' &&
  (callAnswered(table) || nowMs >= table.call!.endsAt);

/**
 * Decide the call (between rounds). Two or more In: the new stake applies;
 * those In keep their order (the dealer stays if In, else the first In in
 * line deals), those sitting out who said In join the back of the line, and
 * those Out sit out (keeping their seat). Fewer than two In: nothing changes.
 */
export function resolveCall(table: KartaTable): KartaTable {
  const call = table.call;
  if (!call) return table;
  const isIn = (id: string) => id === call.byUserId || call.answers[id] === 'IN';
  const line = [table.starterId, ...table.queue];
  const bench = table.bench ?? [];
  const active = [...line.filter(isIn), ...bench.filter(isIn)];
  const result = (passed: boolean): KartaCallResult => ({
    amountMinor: call.amountMinor,
    byUserId: call.byUserId,
    passed,
    inIds: active,
    outIds: seatedIds(table).filter((id) => !isIn(id)),
  });
  if (active.length < 2) return { ...table, call: null, lastCall: result(false) };
  const [starterId, ...queue] = active;
  return {
    ...table,
    starterId,
    queue,
    bench: [...bench.filter((id) => !isIn(id)), ...line.filter((id) => !isIn(id))],
    stakeMinor: call.amountMinor,
    call: null,
    lastCall: result(true),
  };
}

/**
 * Sit out: keep the seat, leave the line (free). Not while playing a round,
 * and two must stay in the line. Between rounds a dealer who sits out hands
 * the deal to the first in line.
 */
export function sitOut(table: KartaTable, userId: string): KartaTable | string {
  if (table.practice) return 'TABLE_PRACTICE';
  if (table.status !== 'PLAYING' && table.status !== 'BETWEEN') return 'TABLE_NOT_STARTED';
  if ((table.bench ?? []).includes(userId)) return table;
  if (inRound(table, userId)) return 'TABLE_IN_ROUND';
  if (activeIds(table).length <= 2) return 'TABLE_NEED_TWO';
  const answers = table.call ? { ...table.call.answers, [userId]: 'OUT' as const } : null;
  const line =
    table.starterId === userId
      ? { starterId: table.queue[0], queue: table.queue.slice(1) }
      : { queue: table.queue.filter((id) => id !== userId) };
  return {
    ...table,
    ...line,
    bench: [...(table.bench ?? []), userId],
    call: table.call && answers ? { ...table.call, answers } : (table.call ?? null),
  };
}

/** Back in: to the back of the line, at the current stake. */
export function sitIn(table: KartaTable, userId: string): KartaTable {
  if (!(table.bench ?? []).includes(userId)) return table;
  return {
    ...table,
    queue: [...table.queue, userId],
    bench: (table.bench ?? []).filter((id) => id !== userId),
  };
}
