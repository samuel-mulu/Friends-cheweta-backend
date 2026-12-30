import { colorOf, isKing } from './dama.board';
import { DamaBoard, DamaColor } from './dama.types';

/**
 * Audit label on new Dama matches (`Match.ruleset`): the draw limit follows
 * what's left on the board ({@link damaDrawLimit}), and a draw shares the
 * platform fee equally (each player gets the stake back less its share).
 */
export const DAMA_DRAW_RULES = 'DAMA_ENDGAME_DRAWS';

/** A side this small, with a king, is a hard endgame to win. */
const FEW_PIECES = 3;

/**
 * Plies without a capture or a man moving that end the game in a draw, for
 * this board. Flying kings make a few pieces with a king very hard to catch,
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
export function damaDrawLimit(board: DamaBoard): number {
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
  if (onlyKings && fewest === 1 && most === 2) return 10;
  const equalKings = kings[DamaColor.LIGHT] === kings[DamaColor.DARK];
  if (fewest === most && most <= FEW_PIECES && equalKings && kings[DamaColor.LIGHT] > 0) return 10;
  const weakHasKing = sides.some((side) => pieces[side] === fewest && kings[side] > 0);
  return fewest <= FEW_PIECES && weakHasKing ? 20 : 30;
}
