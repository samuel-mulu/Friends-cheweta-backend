/**
 * The turn rules a Ludo match is played with. Chosen once for the match
 * (see LUDO_RULESET / LUDO_RULESET_SINCE) and stored in its state, so a match
 * never changes rules while it is played and replays show the rules it had.
 *
 * - LEGACY: three rolls per turn while all tokens are in the yard; otherwise
 *   the classic rules below.
 * - TRADITIONAL: classic Ludo, one normal roll per turn:
 *   - only a genuine 6 brings a token out of the yard;
 *   - a 6, a capture or a token home earns one extra roll (one at most per
 *     move, however many apply; none for the move that wins);
 *   - the third six in a row ends the turn.
 *   The dice are never changed.
 * - FIRST_ENTRY_V1: an experiment for free practice only, never for stakes.
 *   TRADITIONAL, except that a player who has not brought out a token yet gets
 *   a better chance of a six after missed turns (FIRST_ENTRY_SIX_TICKETS).
 *   Those rolls are NOT uniform or independent dice and must be disclosed as
 *   such: docs/LUDO-FIRST-ENTRY-V1.md.
 */
/** The rule sets live matches can be configured with (LUDO_RULESET). */
export const LUDO_RULESETS = ['LEGACY', 'TRADITIONAL'] as const;
export type LudoLiveRulesetId = (typeof LUDO_RULESETS)[number];

export const FIRST_ENTRY_V1 = 'FIRST_ENTRY_V1' as const;
/** Every rule set a match can be stored with. */
export type LudoRulesetId = LudoLiveRulesetId | typeof FIRST_ENTRY_V1;

/** Stored in the state of a match not played under LEGACY (absent: LEGACY). */
export type LudoTurnRules = {
  ruleset: Exclude<LudoRulesetId, 'LEGACY'>;
};

/**
 * An entry roll draws one of this many equally likely tickets. 600 and not 120:
 * what is left after the sixes then always divides by five, so 1 to 5 stay
 * exactly equal at every step.
 */
export const ENTRY_TICKETS = 600;

/**
 * FIRST_ENTRY_V1: how many of the 600 tickets are a six after 0, 1, 2 ... 6 (or
 * more) missed entry turns: 1/6, 1/6, 20%, 25%, 30%, 35%, 40%. Never certain.
 * Published odds: changing them needs a new rule set id.
 */
export const FIRST_ENTRY_SIX_TICKETS = [100, 100, 120, 150, 180, 210, 240] as const;
export const FIRST_ENTRY_MAX_MISSES = FIRST_ENTRY_SIX_TICKETS.length - 1;

/** The face of [ticket] (0-599): the first [sixTickets] are a six, 1-5 share the rest equally. */
export function entryFace(ticket: number, sixTickets: number): number {
  return ticket < sixTickets ? 6 : 1 + ((ticket - sixTickets) % 5);
}

/** Why a move or roll earned another roll. */
export type LudoBonusReason = 'SIX' | 'CAPTURE' | 'HOME';

export function isLudoRuleset(value: unknown): value is LudoRulesetId {
  return value === FIRST_ENTRY_V1 || (LUDO_RULESETS as readonly unknown[]).includes(value);
}
