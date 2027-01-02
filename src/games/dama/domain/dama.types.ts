/**
 * Ethiopian Dama (ዳማ). The rules version is chosen per game mode: two types,
 * each with compulsory capture, free capture, or free capture with a claim.
 * - DAMA_ET_V1 (ታንከኛ): men capture forward and backward.
 * - DAMA_ET_FORWARD_V1 (እግረኛ): men capture forward only (every jump of a
 *   multi-capture too). Everything else, kings included, is the same.
 * - DAMA_ET_FREE_V1, DAMA_ET_FORWARD_FREE_V1 (መብላት በምርጫ): the same two types,
 *   but capturing is optional and a multi-capture may stop after any jump.
 * - DAMA_ET_CLAIM_V1, DAMA_ET_FORWARD_CLAIM_V1 (የረሳ ይበላል): free capture, but a
 *   player who takes less than the most may lose the piece that could have
 *   taken it, when the opponent notices before their own move (`CLAIM`).
 *
 * Board: 8×8, play on the dark squares only. Squares are indexed 0..63 as
 * `row * 8 + col`; row 0 is Light's back rank, row 7 is Dark's. A square is
 * dark when `(row + col)` is even, so a1 (index 0) is dark.
 */
export const DAMA_ET_V1 = 'DAMA_ET_V1' as const;
export const DAMA_ET_FORWARD_V1 = 'DAMA_ET_FORWARD_V1' as const;
export const DAMA_ET_FREE_V1 = 'DAMA_ET_FREE_V1' as const;
export const DAMA_ET_FORWARD_FREE_V1 = 'DAMA_ET_FORWARD_FREE_V1' as const;
export const DAMA_ET_CLAIM_V1 = 'DAMA_ET_CLAIM_V1' as const;
export const DAMA_ET_FORWARD_CLAIM_V1 = 'DAMA_ET_FORWARD_CLAIM_V1' as const;
export type DamaRulesVersion =
  | typeof DAMA_ET_V1
  | typeof DAMA_ET_FORWARD_V1
  | typeof DAMA_ET_FREE_V1
  | typeof DAMA_ET_FORWARD_FREE_V1
  | typeof DAMA_ET_CLAIM_V1
  | typeof DAMA_ET_FORWARD_CLAIM_V1;

export const DAMA_RULES_VERSIONS: readonly DamaRulesVersion[] = [
  DAMA_ET_V1,
  DAMA_ET_FORWARD_V1,
  DAMA_ET_FREE_V1,
  DAMA_ET_FORWARD_FREE_V1,
  DAMA_ET_CLAIM_V1,
  DAMA_ET_FORWARD_CLAIM_V1,
];

/** Each free-capture version (with or without the claim) and the compulsory one of the same type. */
export const DAMA_FREE_CAPTURE_BASE: Readonly<Record<string, DamaRulesVersion>> = {
  [DAMA_ET_FREE_V1]: DAMA_ET_V1,
  [DAMA_ET_FORWARD_FREE_V1]: DAMA_ET_FORWARD_V1,
  [DAMA_ET_CLAIM_V1]: DAMA_ET_V1,
  [DAMA_ET_FORWARD_CLAIM_V1]: DAMA_ET_FORWARD_V1,
};

export function isDamaRulesVersion(value: string): value is DamaRulesVersion {
  return (DAMA_RULES_VERSIONS as readonly string[]).includes(value);
}

/** Whether men may capture backwards under these rules (kings always may). */
export function menCaptureBackward(rules: DamaRulesVersion): boolean {
  return (DAMA_FREE_CAPTURE_BASE[rules] ?? rules) !== DAMA_ET_FORWARD_V1;
}

/** Whether capturing is optional (and may stop after any jump) under these rules. */
export function captureIsFree(rules: DamaRulesVersion): boolean {
  return rules in DAMA_FREE_CAPTURE_BASE;
}

/** Whether a missed capture can be claimed by the opponent under these rules. */
export function missedCaptureIsClaimable(rules: DamaRulesVersion): boolean {
  return rules === DAMA_ET_CLAIM_V1 || rules === DAMA_ET_FORWARD_CLAIM_V1;
}

export enum DamaColor {
  LIGHT = 'LIGHT',
  DARK = 'DARK',
}

export enum DamaPhase {
  PLAYING = 'PLAYING',
  FINISHED = 'FINISHED',
}

/**
 * One character per square (64 chars):
 * `.` empty, `l` light man, `L` light king, `d` dark man, `D` dark king.
 * Compact, JSON-friendly and readable in tests.
 */
export type DamaBoard = string;

export const EMPTY = '.';
export type DamaCell = '.' | 'l' | 'L' | 'd' | 'D';

export type DamaPlayer = {
  userId: string;
  color: DamaColor;
};

/** `path[0]` is the starting square; the piece ends on the last square. */
export type DamaMove = {
  path: number[];
  /** Squares of the captured pieces, in capture order (empty for a quiet move). */
  captured: number[];
};

export type DamaResult = 'WIN' | 'DRAW';
export type DamaFinishReason = 'NO_PIECES' | 'NO_MOVES' | 'RESIGN' | 'DRAW_RULE' | 'DRAW_AGREED';

/** A draw one player offered and the other has not answered yet. */
export type DamaDrawOffer = {
  by: string;
  /** The state version the offer made; an answer must have seen it. */
  version: number;
  expiresAtMs: number;
};

export type DamaGameState = {
  matchId: string;
  rulesVersion: DamaRulesVersion;
  version: number;
  phase: DamaPhase;
  /** Light first (Light moves first). */
  players: DamaPlayer[];
  board: DamaBoard;
  currentPlayerId: string | null;
  /** Plies played in total. */
  plyCount: number;
  /** Plies since the last capture or man move (draw rule). */
  pliesSinceProgress: number;
  /**
   * New matches: the plies without progress that end this game in a draw,
   * from what's left on the board (`damaDrawLimit`, updated every move).
   * Absent (matches started before): the old fixed {@link DAMA_DRAW_PLIES}.
   */
  drawLimit?: number;
  /**
   * 2: one limit for every board and draws by agreement (`DRAW_RULES_AGREED`).
   * Absent (matches started before): the limits by board, no offers.
   */
  drawRules?: number;
  /** With `drawRules` 2: the offer waiting for an answer. */
  drawOffer?: DamaDrawOffer | null;
  /** With `drawRules` 2: offers each player made, and the ply of the last one. */
  drawOffers?: Record<string, { count: number; ply: number }>;
  /**
   * With `drawRules` 2: the version that last changed the turn or the board.
   * Offers and answers raise only `version`, so a move sent just before one
   * arrives is still good.
   */
  boardVersion?: number;
  lastMove: DamaMove | null;
  /**
   * Claim rules only: the player to move may still claim a missed capture (one
   * try, before their move). It says nothing about whether one was missed.
   */
  claimOpen?: boolean;
  /** Winner first; empty for a draw. */
  winnerOrder: string[];
  result: DamaResult | null;
  finishReason: DamaFinishReason | null;
};

/**
 * Plies without a capture or a man moving that end the game in a draw (20
 * each) in matches without a `drawLimit`; also the most any limit allows.
 */
export const DAMA_DRAW_PLIES = 40;
export const DAMA_PIECES_PER_PLAYER = 12;
