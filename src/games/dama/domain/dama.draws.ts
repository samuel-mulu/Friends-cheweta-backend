import { colorOf, isKing } from './dama.board';
import { DamaBoard, DamaColor } from './dama.types';

/**
 * Audit label on new Dama matches (`Match.ruleset`): the draw limit follows
 * what's left on the board ({@link damaDrawLimit}), and a draw shares the
 * platform fee equally (each player gets the stake back less its share).
 */
export const DAMA_DRAW_RULES = 'DAMA_ENDGAME_DRAWS';

/**
 * Plies without a capture or a man moving that end the game in a draw, for
 * this board. Flying kings make a lone king very hard to catch, so hopeless
 * endings stop sooner:
 * - 1 king vs 1 king: at once (0);
 * - 1 king vs 2 kings: 5 moves each (10);
 * - anything else, 1 king vs 3+ included: 15 moves each (30), enough to win
 *   a won ending with good play.
 * The runtime declares the draw only when the side to move has no capture.
 */
export function damaDrawLimit(board: DamaBoard): number {
  const kings = { [DamaColor.LIGHT]: 0, [DamaColor.DARK]: 0 };
  for (const cell of board) {
    const color = colorOf(cell);
    if (color === null) continue;
    if (!isKing(cell)) return 30; // a man can still move: the usual limit
    kings[color] += 1;
  }
  const weak = Math.min(kings[DamaColor.LIGHT], kings[DamaColor.DARK]);
  const strong = Math.max(kings[DamaColor.LIGHT], kings[DamaColor.DARK]);
  if (weak === 1 && strong === 1) return 0;
  if (weak === 1 && strong === 2) return 10;
  return 30;
}
