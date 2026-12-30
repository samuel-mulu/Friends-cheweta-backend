import {
  DAMA_ET_FORWARD_FREE_V1,
  DAMA_ET_FORWARD_V1,
  DAMA_ET_FREE_V1,
  DAMA_ET_V1,
  DamaCell,
  DamaColor,
  boardFrom,
  countPieces,
  initialBoard,
} from '../domain';
import { applyMove, legalMoves, movableSquares } from './dama.moves';

/** "c3" → square index (a1 = 0, row-major from Light's side). */
const sq = (name: string): number => (Number(name.slice(1)) - 1) * 8 + (name.charCodeAt(0) - 97);
const board = (pieces: Record<string, DamaCell>) =>
  boardFrom(Object.fromEntries(Object.entries(pieces).map(([name, cell]) => [sq(name), cell])));
const paths = (moves: { path: number[] }[]) => moves.map((move) => move.path).sort();

describe('Dama moves (DAMA_ET_V1)', () => {
  it('starts with 12 men each and 7 opening moves per side', () => {
    const start = initialBoard();
    expect(countPieces(start, DamaColor.LIGHT)).toBe(12);
    expect(countPieces(start, DamaColor.DARK)).toBe(12);
    expect(legalMoves(start, DamaColor.LIGHT)).toHaveLength(7);
    expect(legalMoves(start, DamaColor.DARK)).toHaveLength(7);
  });

  it('a man steps one square diagonally forward only', () => {
    const light = legalMoves(board({ c3: 'l' }), DamaColor.LIGHT);
    expect(paths(light)).toEqual(
      paths([{ path: [sq('c3'), sq('b4')] }, { path: [sq('c3'), sq('d4')] }]),
    );
    const dark = legalMoves(board({ c3: 'd' }), DamaColor.DARK);
    expect(paths(dark)).toEqual(
      paths([{ path: [sq('c3'), sq('b2')] }, { path: [sq('c3'), sq('d2')] }]),
    );
  });

  it('capturing is compulsory', () => {
    const moves = legalMoves(board({ c3: 'l', a3: 'l', d4: 'd' }), DamaColor.LIGHT);
    expect(moves).toEqual([{ path: [sq('c3'), sq('e5')], captured: [sq('d4')] }]);
    expect(movableSquares(moves)).toEqual([sq('c3')]);
  });

  it('a man may capture backwards', () => {
    const moves = legalMoves(board({ e5: 'l', d4: 'd' }), DamaColor.LIGHT);
    expect(moves).toEqual([{ path: [sq('e5'), sq('c3')], captured: [sq('d4')] }]);
  });

  it('only the sequence capturing the most pieces is legal', () => {
    const moves = legalMoves(
      board({ c3: 'l', a5: 'l', d4: 'd', f6: 'd', b6: 'd' }),
      DamaColor.LIGHT,
    );
    // a5xc7 (1) and c3xe5 (1) lose to c3xe5xg7 (2)
    expect(moves).toEqual([
      { path: [sq('c3'), sq('e5'), sq('g7')], captured: [sq('d4'), sq('f6')] },
    ]);
  });

  it('equal maximum captures are all offered', () => {
    const moves = legalMoves(board({ c3: 'l', b4: 'd', d4: 'd' }), DamaColor.LIGHT);
    expect(paths(moves)).toEqual(
      paths([{ path: [sq('c3'), sq('a5')] }, { path: [sq('c3'), sq('e5')] }]),
    );
  });

  it('a king flies: slides any distance', () => {
    const moves = legalMoves(board({ d4: 'L' }), DamaColor.LIGHT);
    expect(moves).toHaveLength(13); // full diagonals through d4
  });

  it('a king captures from distance and may land on any empty square beyond', () => {
    const moves = legalMoves(board({ a1: 'L', d4: 'd' }), DamaColor.LIGHT);
    expect(paths(moves)).toEqual(
      paths(['e5', 'f6', 'g7', 'h8'].map((to) => ({ path: [sq('a1'), sq(to)] }))),
    );
    expect(moves.every((move) => move.captured[0] === sq('d4'))).toBe(true);
  });

  it('a king must choose the landing square that continues the capture', () => {
    const moves = legalMoves(board({ a1: 'L', d4: 'd', e7: 'd' }), DamaColor.LIGHT);
    expect(moves).toEqual([
      { path: [sq('a1'), sq('f6'), sq('d8')], captured: [sq('d4'), sq('e7')] },
    ]);
  });

  it('a piece cannot be jumped twice (captured pieces stay until the move ends)', () => {
    const moves = legalMoves(board({ a1: 'L', b2: 'd' }), DamaColor.LIGHT);
    expect(moves).toHaveLength(6); // c3..h8, one capture each, no loop back over b2
    expect(moves.every((move) => move.captured.length === 1)).toBe(true);
  });

  it('a captured piece blocks the line for the rest of the move', () => {
    // After a1xd4 → e5, the way back down to b2 runs into d4 (still on the board).
    const moves = legalMoves(board({ a1: 'L', d4: 'd', b2: 'l', c5: 'd' }), DamaColor.LIGHT);
    for (const move of moves) expect(new Set(move.captured).size).toBe(move.captured.length);
  });

  it('a man passing the far row mid-capture is not crowned', () => {
    const moves = legalMoves(board({ d6: 'l', e7: 'd', g7: 'd' }), DamaColor.LIGHT);
    expect(moves).toEqual([
      { path: [sq('d6'), sq('f8'), sq('h6')], captured: [sq('e7'), sq('g7')] },
    ]);
    const after = applyMove(board({ d6: 'l', e7: 'd', g7: 'd' }), moves[0]);
    expect(after.promoted).toBe(false);
    expect(after.board[sq('h6')]).toBe('l');
    expect(countPieces(after.board, DamaColor.DARK)).toBe(0);
  });

  it('a man that ends on the far row is crowned', () => {
    const after = applyMove(board({ c7: 'l' }), { path: [sq('c7'), sq('d8')], captured: [] });
    expect(after).toEqual({ board: board({ d8: 'L' }), promoted: true });
    const dark = applyMove(board({ b2: 'd' }), { path: [sq('b2'), sq('a1')], captured: [] });
    expect(dark.board[sq('a1')]).toBe('D');
  });
});

describe('Dama moves (DAMA_ET_FORWARD_V1, እግረኛ)', () => {
  const forward = (pieces: Record<string, DamaCell>, color: DamaColor) =>
    legalMoves(board(pieces), color, DAMA_ET_FORWARD_V1);

  it('defaults to ታንከኛ (backward captures allowed)', () => {
    const pieces = { e5: 'l', d4: 'd' } as const;
    expect(legalMoves(board(pieces), DamaColor.LIGHT)).toEqual(
      legalMoves(board(pieces), DamaColor.LIGHT, DAMA_ET_V1),
    );
  });

  it('a man may not capture backwards; it steps instead', () => {
    const moves = forward({ e5: 'l', d4: 'd' }, DamaColor.LIGHT);
    expect(moves.every((move) => move.captured.length === 0)).toBe(true);
    expect(paths(moves)).toEqual(
      paths([{ path: [sq('e5'), sq('d6')] }, { path: [sq('e5'), sq('f6')] }]),
    );
  });

  it('dark men capture forward only too (down the board)', () => {
    expect(forward({ d4: 'd', e5: 'l' }, DamaColor.DARK).some((m) => m.captured.length)).toBe(
      false,
    );
    expect(forward({ e5: 'd', d4: 'l' }, DamaColor.DARK)).toEqual([
      { path: [sq('e5'), sq('c3')], captured: [sq('d4')] },
    ]);
  });

  it('a man still captures forward, and that capture is compulsory', () => {
    const moves = forward({ c3: 'l', a3: 'l', d4: 'd' }, DamaColor.LIGHT);
    expect(moves).toEqual([{ path: [sq('c3'), sq('e5')], captured: [sq('d4')] }]);
  });

  it('a multi-capture cannot turn backwards', () => {
    const pieces = { c3: 'l', d4: 'd', f4: 'd' } as const;
    // ታንከኛ: c3xe5xg3 (forward then backward) takes 2.
    expect(legalMoves(board(pieces), DamaColor.LIGHT)).toEqual([
      { path: [sq('c3'), sq('e5'), sq('g3')], captured: [sq('d4'), sq('f4')] },
    ]);
    // እግረኛ: the chain stops after the forward jump.
    expect(forward(pieces, DamaColor.LIGHT)).toEqual([
      { path: [sq('c3'), sq('e5')], captured: [sq('d4')] },
    ]);
  });

  it('a forward chain of several jumps still counts', () => {
    expect(forward({ c3: 'l', d4: 'd', f6: 'd' }, DamaColor.LIGHT)).toEqual([
      { path: [sq('c3'), sq('e5'), sq('g7')], captured: [sq('d4'), sq('f6')] },
    ]);
  });

  it('kings are unchanged: they still capture backwards from afar', () => {
    const moves = forward({ h8: 'L', d4: 'd' }, DamaColor.LIGHT);
    expect(paths(moves)).toEqual(
      paths(['c3', 'b2', 'a1'].map((to) => ({ path: [sq('h8'), sq(to)] }))),
    );
    expect(moves.every((move) => move.captured[0] === sq('d4'))).toBe(true);
  });
});

describe('Dama moves with free capture (መብላት በምርጫ)', () => {
  const free = (pieces: Record<string, DamaCell>) =>
    legalMoves(board(pieces), DamaColor.LIGHT, DAMA_ET_FREE_V1);

  it('a capture may be declined: quiet moves of every piece stay legal', () => {
    expect(paths(free({ c3: 'l', a3: 'l', d4: 'd' }))).toEqual(
      paths([
        { path: [sq('c3'), sq('e5')] },
        { path: [sq('c3'), sq('b4')] },
        { path: [sq('a3'), sq('b4')] },
      ]),
    );
  });

  it('a multi-capture may stop after any jump', () => {
    const captures = free({ c3: 'l', d4: 'd', f6: 'd' }).filter((move) => move.captured.length);
    expect(captures).toHaveLength(2);
    expect(captures).toEqual(
      expect.arrayContaining([
        { path: [sq('c3'), sq('e5')], captured: [sq('d4')] },
        { path: [sq('c3'), sq('e5'), sq('g7')], captured: [sq('d4'), sq('f6')] },
      ]),
    );
  });

  it('smaller captures are legal next to bigger ones', () => {
    const captures = free({ c3: 'l', d4: 'd', f6: 'd', a3: 'l', b4: 'd' }).filter(
      (move) => move.captured.length,
    );
    expect(paths(captures)).toEqual(
      paths([
        { path: [sq('c3'), sq('e5')] },
        { path: [sq('c3'), sq('e5'), sq('g7')] },
        { path: [sq('c3'), sq('a5')] },
        { path: [sq('a3'), sq('c5')] },
        { path: [sq('a3'), sq('c5'), sq('e3')] },
      ]),
    );
  });

  it('keeps the type: men of እግረኛ still capture forward only', () => {
    const pieces = { e5: 'l', d4: 'd' } as const;
    const captures = (moves: { captured: number[] }[]) => moves.filter((m) => m.captured.length);
    expect(captures(free(pieces))).toHaveLength(1);
    expect(
      captures(legalMoves(board(pieces), DamaColor.LIGHT, DAMA_ET_FORWARD_FREE_V1)),
    ).toHaveLength(0);
  });
});
