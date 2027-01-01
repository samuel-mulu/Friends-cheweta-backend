/**
 * Board geometry a rules version plays on. Progress is player-relative:
 * -1 = yard, 0..lapSquares-1 = shared track, then `homeColumnLength` private
 * cells, then the finish. The shared loop always has `trackLength` cells, but a
 * colour visits only `lapSquares` of them before turning into its home column.
 */
export type LudoBoardRules = {
  trackLength: number;
  lapSquares: number;
  homeColumnLength: number;
};

/** Standard board: 51 shared squares per colour, 5 home cells, finish = 56. */
export const LUDO_STANDARD_BOARD: LudoBoardRules = {
  trackLength: 52,
  lapSquares: 51,
  homeColumnLength: 5,
};

/**
 * Classic Ludo (መመለስ ያለበት): a six brings a token out, a capture and bringing
 * a token home each earn an extra roll, a lone legal move is played for you,
 * and a token turns into its home column right after the square in front of it.
 */
export const LUDO_CLASSIC_V3 = {
  version: 'LUDO_CLASSIC_V3' as const,
  minPlayers: 2,
  maxPlayers: 4,
  tokensPerPlayer: 4,
  dieSides: 6,
  requireSixToDeploy: true,
  sixGrantsExtraRoll: true,
  maxConsecutiveSixes: 3,
  thirdConsecutiveSixForfeitsRoll: true,
  /** Landing on a lone opponent (off a safe square) sends it back to its yard. */
  captureEnabled: true,
  /**
   * "Forget to send back and you lose": moving another token while a capture
   * was possible forfeits the match. Captures are never hinted to the player.
   */
  missedCaptureLoses: false,
  captureGrantsExtraRoll: true,
  safeSquaresEnabled: true,
  // Older matches only: see LudoGameState.openStacks.
  blockadeEnabled: true,
  blockadeMinTokens: 2,
  exactRollToFinish: true,
  finishGrantsExtraRoll: true,
  autoMoveSingleLegal: true,
  firstPlayerMethod: 'HIGHEST_PRE_ROLL' as const,
  direction: 'CLOCKWISE' as const,
  board: LUDO_STANDARD_BOARD,
} as const;

/**
 * Player-facing Ludo types (a game mode picks one by its rules version):
 * - መመለስ ያለበት (with sending back): LUDO_CLASSIC_V3, the classic rules.
 * - መመለስ የሌለበት (no sending back): nobody can be captured; tokens of
 *   different players may share any square.
 * - መመለስ የረሳ ይሸነፋል (forget to send back and you lose): classic rules, but
 *   moving another token while a capture was possible forfeits the match.
 */
export const LUDO_NO_CAPTURE_V1 = {
  ...LUDO_CLASSIC_V3,
  version: 'LUDO_NO_CAPTURE_V1' as const,
  captureEnabled: false,
  captureGrantsExtraRoll: false,
} as const;

export const LUDO_MISSED_CAPTURE_V1 = {
  ...LUDO_CLASSIC_V3,
  version: 'LUDO_MISSED_CAPTURE_V1' as const,
  missedCaptureLoses: true,
} as const;

export type LudoRules =
  typeof LUDO_CLASSIC_V3 | typeof LUDO_NO_CAPTURE_V1 | typeof LUDO_MISSED_CAPTURE_V1;
export type LudoRulesVersion = LudoRules['version'];

const RULES: Record<LudoRulesVersion, LudoRules> = {
  LUDO_CLASSIC_V3,
  LUDO_NO_CAPTURE_V1,
  LUDO_MISSED_CAPTURE_V1,
};

export const LUDO_RULES_VERSIONS = Object.keys(RULES) as LudoRulesVersion[];

export function isLudoRulesVersion(version: string): version is LudoRulesVersion {
  return Object.prototype.hasOwnProperty.call(RULES, version);
}

/** Rules for a stored match/state. A match keeps the version it was created with. */
export function rulesFor(version: string): LudoRules {
  if (!isLudoRulesVersion(version)) throw new Error(`Unsupported Ludo rules version: ${version}`);
  return RULES[version];
}
