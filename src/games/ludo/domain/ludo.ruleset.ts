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
 */
export const LUDO_RULESETS = ['LEGACY', 'TRADITIONAL'] as const;
export type LudoRulesetId = (typeof LUDO_RULESETS)[number];

/** Stored in the state of a match created under TRADITIONAL (absent: LEGACY). */
export type LudoTurnRules = {
  ruleset: 'TRADITIONAL';
};

/** Why a move or roll earned another roll. */
export type LudoBonusReason = 'SIX' | 'CAPTURE' | 'HOME';

export function isLudoRuleset(value: unknown): value is LudoRulesetId {
  return typeof value === 'string' && (LUDO_RULESETS as readonly string[]).includes(value);
}
