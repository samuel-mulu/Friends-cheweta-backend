/**
 * More sixes (shown to players in How to Play): the roll that opens a turn is a
 * six 60% of the time, in every turn of the match, whether a token is out or
 * not. Starting rolls and bonus rolls are a fair die: with 60% there too, three
 * sixes in a row (turn lost) would end about one turn in five.
 * The same for every player and bot, whatever the stake.
 */
export const SIX_TICKETS = 360; // of ENTRY_TICKETS

/** Highest stored count of turn-opening rolls without a six (a record; it no longer changes the odds). */
export const SIX_MAX_MISSES = 5;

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
