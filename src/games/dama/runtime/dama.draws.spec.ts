import { DamaCell, assertValidDamaState, boardFrom, damaDrawLimit, initialBoard } from '../domain';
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
    expect(damaDrawLimit(board({ a1: 'L', h2: 'D', h4: 'D', g7: 'D' }))).toBe(30);
    expect(damaDrawLimit(board({ a1: 'L', h2: 'D', c3: 'l' }))).toBe(30); // a man can still move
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

  it('refuses a broken limit', () => {
    const broken = position({ a1: 'L', h2: 'D', c3: 'l' }, { drawLimit: 41 });
    expect(() => assertValidDamaState(broken.game)).toThrow('DAMA_INVARIANT_DRAW_LIMIT');
  });
});
