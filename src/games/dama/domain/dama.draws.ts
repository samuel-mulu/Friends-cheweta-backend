import { colorOf, isKing } from './dama.board';
import { DamaBoard, DamaColor } from './dama.types';

/**
 * Audit label on new Dama matches (`Match.ruleset`): the draw limit follows
 * what's left on the board ({@link damaDrawLimit}), and a draw shares the
 * platform fee equally (each player gets the stake back less its share).
 */
export const DAMA_DRAW_RULES = 'DAMA_ENDGAME_DRAWS';

/** `DamaGameState.drawRules` of new matches: {@link DRAW_MOVES_EACH} and draws by agreement. */
export const DRAW_RULES_AGREED = 2;
/** Moves each without a capture or a man moving that end a game in a draw. */
export const DRAW_MOVES_EACH = 13;
/** A draw can be offered once this many moves each, or fewer, are left before it. */
export const DRAW_OFFER_FROM_EACH = 10;
/**
 * In an ending this small (pieces in all), with a king on both sides, a draw can
 * be offered at once.
 */
export const DRAW_OFFER_SMALL_PIECES = 6;
/** Offers a player may make in one game, and their own moves between two. */
export const DRAW_OFFERS_MAX = 3;
export const DRAW_OFFER_GAP_MOVES = 3;
/** How long an offer waits for its answer, and the slack for a slow network. */
export const DRAW_OFFER_MS = 10_000;
export const DRAW_OFFER_GRACE_MS = 2_000;

/** A side this small, with a king, is a hard endgame to win. */
const FEW_PIECES = 3;

/**
 * Plies without a capture or a man moving that end the game in a draw, for
 * this board. With {@link DRAW_RULES_AGREED}: 1 king vs 1 king at once (0),
 * anything else {@link DRAW_MOVES_EACH} each. Matches started before keep these:
 * flying kings make a few pieces with a king very hard to catch,
 * so such endings stop sooner:
 * - only 1 king vs 1 king: at once (0);
 * - only 1 king vs 2 kings: 5 moves each (10);
 * - equal small game: both sides have the same pieces (3 or less) and the same
 *   kings (1 or more): 5 moves each (10);
 * - the side with fewer pieces has 3 or less, a king among them (equal
 *   counts: either side has a king): 10 moves each (20);
 * - anything else: 15 moves each (30).
 * The runtime declares the draw only when the side to move has no capture.
 */
export function damaDrawLimit(board: DamaBoard, drawRules?: number): number {
  const pieces = { [DamaColor.LIGHT]: 0, [DamaColor.DARK]: 0 };
  const kings = { [DamaColor.LIGHT]: 0, [DamaColor.DARK]: 0 };
  for (const cell of board) {
    const color = colorOf(cell);
    if (color === null) continue;
    pieces[color] += 1;
    if (isKing(cell)) kings[color] += 1;
  }
  const sides = [DamaColor.LIGHT, DamaColor.DARK];
  const fewest = Math.min(...sides.map((side) => pieces[side]));
  const most = Math.max(...sides.map((side) => pieces[side]));
  const onlyKings = sides.every((side) => kings[side] === pieces[side]);
  if (onlyKings && fewest === 1 && most === 1) return 0;
  if (drawRules === DRAW_RULES_AGREED) return DRAW_MOVES_EACH * 2;
  if (onlyKings && fewest === 1 && most === 2) return 10;
  const equalKings = kings[DamaColor.LIGHT] === kings[DamaColor.DARK];
  if (fewest === most && most <= FEW_PIECES && equalKings && kings[DamaColor.LIGHT] > 0) return 10;
  const weakHasKing = sides.some((side) => pieces[side] === fewest && kings[side] > 0);
  return fewest <= FEW_PIECES && weakHasKing ? 20 : 30;
}

/** May a draw be offered on this board, [pliesLeft] before the automatic one? */
export function damaDrawCanBeOffered(board: DamaBoard, pliesLeft: number): boolean {
  if (pliesLeft <= DRAW_OFFER_FROM_EACH * 2) return true;
  const pieces = [...board].filter((cell) => colorOf(cell) !== null).length;
  return pieces <= DRAW_OFFER_SMALL_PIECES && board.includes('L') && board.includes('D');
}
