/**
 * More sixes (every Ludo match created since the six-help release; shown to
 * players in How to Play). The chance of a six on the roll that opens a
 * player's turn, by how many such rolls they have made since their last six.
 * While they never had a token out: 39%, 41%, 43%, 45%, 47%, then 50%. For good
 * after that: 1/6, 20%, 25%, 30%, then 35%. Never certain. Any six (bonus rolls
 * too) starts the row again. Starting rolls and bonus rolls are a fair die and never count.
 * The same for every player and bot, whatever the stake.
 */
export const SIX_TICKETS_BEFORE_ENTRY = [234, 246, 258, 270, 282, 300] as const;
export const SIX_TICKETS_AFTER_ENTRY = [100, 120, 150, 180, 210, 210] as const;
export const SIX_MAX_MISSES = SIX_TICKETS_BEFORE_ENTRY.length - 1;

/** The six tickets (of 600) for a turn-opening roll after [misses] rolls without a six. */
export function sixTicketsFor(misses: number, everOut: boolean): number {
  return (everOut ? SIX_TICKETS_AFTER_ENTRY : SIX_TICKETS_BEFORE_ENTRY)[misses];
}

/**
 * DRAIN ONLY: matches created before the six help (they carry `entryMisses`)
 * finish with help to get the first token out only.
 *
 * While a player has no token out yet, each turn they miss a six makes a six
 * a little more likely on the roll that opens their next turn: 1/6, 1/6, 20%,
 * 25%, 30%, 35%, then 40% at most. Never certain. Their first token out ends it
 * for good; every other roll is a fair die (each face 1/6). The same for every
 * player and bot.
 *
 * Odds are stored and recorded as six tickets of 600.
 */
export const ENTRY_TICKETS = 600;

/**
 * A roll draws one of these equally likely numbers, five to a ticket: what is
 * left after the sixes always divides by five, so 1 to 5 stay exactly equal.
 */
export const ENTRY_DRAWS = ENTRY_TICKETS * 5;

/** Six tickets (of 600) after 0, 1, 2 ... 6 or more missed turns. */
export const ENTRY_SIX_TICKETS = [100, 100, 120, 150, 180, 210, 240] as const;
export const ENTRY_MAX_MISSES = ENTRY_SIX_TICKETS.length - 1;

/** The face of [draw] (0 to ENTRY_DRAWS - 1): the first [sixTickets] tickets are a six, 1-5 share the rest equally. */
export function entryFace(draw: number, sixTickets: number): number {
  const sixes = sixTickets * 5;
  return draw < sixes ? 6 : 1 + ((draw - sixes) % 5);
}
