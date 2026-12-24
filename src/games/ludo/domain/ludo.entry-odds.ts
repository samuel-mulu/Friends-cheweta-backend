/**
 * Help to get the first token out (every Ludo match created since December
 * 2026; shown to players in How to Play).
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
