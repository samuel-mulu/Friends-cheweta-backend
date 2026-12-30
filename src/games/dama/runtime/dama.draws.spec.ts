import {
  DAMA_ET_FREE_V1,
  DamaCell,
  assertValidDamaState,
  boardFrom,
  damaDrawLimit,
  initialBoard,
} from '../domain';
import { DamaMatchRuntimeState, DamaRuntimeEventType } from './dama.runtime.types';
import { createDamaMatch, executeDamaCommand } from './dama.match-runtime';

const sq = (name: string): number => (Number(name.slice(1)) - 1) * 8 + (name.charCodeAt(0) - 97);
const board = (pieces: Record<string, DamaCell>) =>
  boardFrom(Object.fromEntries(Object.entries(pieces).map(([name, cell]) => [sq(name), cell])));
const position = (
  pieces: Record<string, DamaCell>,
  patch: Partial<DamaMatchRuntimeState['game']> = {},
): DamaMatchRuntimeState => {
  const state = createDamaMatch('m1', 'light', 'dark');
  const next = board(pieces);
  return { game: { ...state.game, board: next, drawLimit: damaDrawLimit(next), ...patch } };
};
const move = (state: DamaMatchRuntimeState, playerId: string, path: string[]) =>
  executeDamaCommand(state, {
    type: 'MOVE',
    commandId: `c${state.game.version}`,
    playerId,
    expectedVersion: state.game.version,
    path: path.map(sq),
  });

describe('Dama endgame draws', () => {
  it('sets the limit from what is left on the board', () => {
    expect(damaDrawLimit(initialBoard())).toBe(30);
    expect(damaDrawLimit(board({ a1: 'L', h8: 'D' }))).toBe(0);
    expect(damaDrawLimit(board({ a1: 'L', h2: 'D', h4: 'D' }))).toBe(10);
  });

  it('a side with 3 pieces or less and a king: 10 moves each, whatever the other has', () => {
    const five = { h2: 'd', h4: 'd', h6: 'd', g7: 'D', e7: 'd' } as const;
    expect(damaDrawLimit(board({ a1: 'L', h2: 'D', h4: 'D', g7: 'D' }))).toBe(20);
    expect(damaDrawLimit(board({ a1: 'L', h2: 'D', c3: 'l' }))).toBe(20);
    expect(damaDrawLimit(board({ a1: 'L', c1: 'l', e1: 'l', ...five }))).toBe(20);
    // Equal counts: a king on either side.
    expect(damaDrawLimit(board({ a1: 'l', c1: 'l', h2: 'D', h4: 'd' }))).toBe(20);
    // No king on the smaller side, or 4 pieces left: the usual limit.
    expect(damaDrawLimit(board({ a1: 'l', c1: 'l', e1: 'l', ...five }))).toBe(30);
    expect(damaDrawLimit(board({ a1: 'L', c1: 'L', e1: 'l', g1: 'l', ...five }))).toBe(30);
  });

  it('the same pieces and the same kings (3 or less each): 5 moves each', () => {
    const pieces = { a1: 'L', c1: 'l', e1: 'l', h8: 'D', f8: 'd', d8: 'd' } as const;
    expect(damaDrawLimit(board(pieces))).toBe(10);
    expect(damaDrawLimit(board({ a1: 'L', c1: 'L', h8: 'D', f8: 'D' }))).toBe(10);
    // Different kings, or no kings at all: as before.
    expect(damaDrawLimit(board({ a1: 'L', c1: 'L', h8: 'D', f8: 'd' }))).toBe(20);
    expect(damaDrawLimit(board({ a1: 'l', c1: 'l', h8: 'd', f8: 'd' }))).toBe(30);
    // 4 each: the usual limit.
    expect(damaDrawLimit(board({ ...pieces, g1: 'l', b8: 'd' }))).toBe(30);

    const quiet = { a3: 'L', c1: 'l', e1: 'l', h8: 'D', f8: 'd', d8: 'd' } as const;
    const ninth = move(position(quiet, { pliesSinceProgress: 8 }), 'light', ['a3', 'b2']);
    expect(ninth.state.game).toMatchObject({ result: null, pliesSinceProgress: 9 });
    const tenth = move(position(quiet, { pliesSinceProgress: 9 }), 'light', ['a3', 'b4']);
    expect(tenth.state.game).toMatchObject({ result: 'DRAW', finishReason: 'DRAW_RULE' });
    // A man's step starts the count again.
    const man = move(position(quiet, { pliesSinceProgress: 9 }), 'light', ['e1', 'f2']);
    expect(man.state.game).toMatchObject({ result: null, pliesSinceProgress: 0 });
  });

  it('1 king against 3: a draw on exactly the 20th ply', () => {
    const pieces = { a1: 'L', h2: 'D', h4: 'D', h6: 'D' } as const;
    const nineteenth = move(position(pieces, { pliesSinceProgress: 18 }), 'light', ['a1', 'b2']);
    expect(nineteenth.state.game).toMatchObject({ result: null, pliesSinceProgress: 19 });
    const twentieth = move(position(pieces, { pliesSinceProgress: 19 }), 'light', ['a1', 'b2']);
    expect(twentieth.state.game).toMatchObject({ result: 'DRAW', finishReason: 'DRAW_RULE' });
  });

  it('new matches start with the usual limit (15 moves each)', () => {
    expect(createDamaMatch('m1', 'light', 'dark').game.drawLimit).toBe(30);
  });

  it('1 king against 1 king is a draw at once', () => {
    const result = move(position({ a1: 'L', h2: 'D' }), 'light', ['a1', 'b2']);
    expect(result.state.game).toMatchObject({
      result: 'DRAW',
      finishReason: 'DRAW_RULE',
      winnerOrder: [],
    });
  });

  it('never draws while the side to move has a capture: it may still win', () => {
    // Light steps onto the long diagonal in front of the dark king.
    const offered = move(position({ a1: 'L', h8: 'D' }), 'light', ['a1', 'c3']);
    expect(offered.state.game.result).toBeNull();
    const taken = move(offered.state, 'dark', ['h8', 'b2']);
    expect(taken.state.game).toMatchObject({
      result: 'WIN',
      finishReason: 'NO_PIECES',
      winnerOrder: ['dark', 'light'],
    });
  });

  it('1 king against 2 kings: a draw after 5 moves each', () => {
    const pieces = { a1: 'L', h2: 'D', h4: 'D' } as const;
    const before = move(position(pieces, { pliesSinceProgress: 8 }), 'light', ['a1', 'b2']);
    expect(before.state.game.result).toBeNull();
    const moved = before.events.find((event) => event.type === DamaRuntimeEventType.PIECE_MOVED);
    expect(moved?.drawLimit).toBe(10);

    const drawn = move(position(pieces, { pliesSinceProgress: 9 }), 'light', ['a1', 'b2']);
    expect(drawn.state.game).toMatchObject({ result: 'DRAW', finishReason: 'DRAW_RULE' });
  });

  it('matches started before keep the old 40-ply rule', () => {
    const old = position({ a1: 'L', h2: 'D' }, { drawLimit: undefined, pliesSinceProgress: 38 });
    const result = move(old, 'light', ['a1', 'b2']);
    expect(result.state.game.result).toBeNull();
    expect(result.state.game.drawLimit).toBeUndefined();
    expect(result.events[0].drawLimit).toBeUndefined();
  });

  it('free capture: one last chance to capture at the limit, then a draw', () => {
    // Light takes b2 and lands in front of the dark king: 1 king against 1.
    const start = position({ a1: 'L', b2: 'd', h8: 'D' }, { rulesVersion: DAMA_ET_FREE_V1 });
    const offered = move(start, 'light', ['a1', 'c3']);
    expect(offered.state.game.result).toBeNull();
    expect(move(offered.state, 'dark', ['h8', 'b2']).state.game.result).toBe('WIN');
    expect(move(offered.state, 'dark', ['h8', 'g7']).state.game).toMatchObject({
      result: 'DRAW',
      finishReason: 'DRAW_RULE',
    });
  });

  it('refuses a broken limit', () => {
    const broken = position({ a1: 'L', h2: 'D', c3: 'l' }, { drawLimit: 41 });
    expect(() => assertValidDamaState(broken.game)).toThrow('DAMA_INVARIANT_DRAW_LIMIT');
  });
});
