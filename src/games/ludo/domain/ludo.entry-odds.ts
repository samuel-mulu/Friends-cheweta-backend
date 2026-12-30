/**
 * More sixes (every Ludo match created since the six-help release; shown to
 * players in How to Play). The chance of a six on the roll that opens a
 * player's turn, by how many such rolls they have made since their last six:
 * 1/6, 20%, 25%, 30%, 35%, then 40% while they never had a token out and 35%
 * for good after that. Never certain. Any six (bonus rolls too) starts again
 * at 1/6. Starting rolls and bonus rolls are a fair die and never count.
 * The same for every player and bot, whatever the stake.
 */
export const SIX_TICKETS_BEFORE_ENTRY = [100, 120, 150, 180, 210, 240] as const;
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
 * An entry roll draws one of 600 equally likely tickets: what is left after
 * the sixes always divides by five, so 1 to 5 stay exactly equal.
 */
export const ENTRY_TICKETS = 600;

/** Six tickets (of 600) after 0, 1, 2 ... 6 or more missed turns. */
export const ENTRY_SIX_TICKETS = [100, 100, 120, 150, 180, 210, 240] as const;
export const ENTRY_MAX_MISSES = ENTRY_SIX_TICKETS.length - 1;

/** The face of [ticket] (0-599): the first [sixTickets] are a six, 1-5 share the rest equally. */
export function entryFace(ticket: number, sixTickets: number): number {
  return ticket < sixTickets ? 6 : 1 + ((ticket - sixTickets) % 5);
}
