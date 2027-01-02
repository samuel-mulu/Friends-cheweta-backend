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
  return {
    game: {
      ...state.game,
      board: next,
      drawLimit: damaDrawLimit(next, state.game.drawRules),
      ...patch,
    },
  };
};
/** A match from before the 13-move rule: the limits by board. */
const before = (pieces: Record<string, DamaCell>, pliesSinceProgress: number) =>
  position(pieces, {
    pliesSinceProgress,
    drawLimit: damaDrawLimit(board(pieces)),
    drawRules: undefined,
    drawOffer: undefined,
    drawOffers: undefined,
    boardVersion: undefined,
  });
const move = (state: DamaMatchRuntimeState, playerId: string, path: string[]) =>
  executeDamaCommand(state, {
    type: 'MOVE',
    commandId: `c${state.game.version}`,
    playerId,
    expectedVersion: state.game.version,
    path: path.map(sq),
  });

describe('Dama endgame draws of matches from before the 13-move rule', () => {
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
    const ninth = move(before(quiet, 8), 'light', ['a3', 'b2']);
    expect(ninth.state.game).toMatchObject({ result: null, pliesSinceProgress: 9 });
    const tenth = move(before(quiet, 9), 'light', ['a3', 'b4']);
    expect(tenth.state.game).toMatchObject({ result: 'DRAW', finishReason: 'DRAW_RULE' });
    // A man's step starts the count again.
    const man = move(before(quiet, 9), 'light', ['e1', 'f2']);
    expect(man.state.game).toMatchObject({ result: null, pliesSinceProgress: 0 });
  });

  it('1 king against 3: a draw on exactly the 20th ply', () => {
    const pieces = { a1: 'L', h2: 'D', h4: 'D', h6: 'D' } as const;
    const nineteenth = move(before(pieces, 18), 'light', ['a1', 'b2']);
    expect(nineteenth.state.game).toMatchObject({ result: null, pliesSinceProgress: 19 });
    const twentieth = move(before(pieces, 19), 'light', ['a1', 'b2']);
    expect(twentieth.state.game).toMatchObject({ result: 'DRAW', finishReason: 'DRAW_RULE' });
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
    const ninth = move(before(pieces, 8), 'light', ['a1', 'b2']);
    expect(ninth.state.game.result).toBeNull();
    const moved = ninth.events.find((event) => event.type === DamaRuntimeEventType.PIECE_MOVED);
    expect(moved?.drawLimit).toBe(10);

    const drawn = move(before(pieces, 9), 'light', ['a1', 'b2']);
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

describe('Dama draws of new matches', () => {
  const pieces = { a3: 'L', c1: 'l', h8: 'D', g1: 'D' } as const;

  it('13 moves each, whatever is left; only 1 king against 1 king is at once', () => {
    expect(createDamaMatch('m1', 'light', 'dark').game.drawLimit).toBe(26);
    const boards: Record<string, DamaCell>[] = [
      pieces,
      { a1: 'L', h2: 'D', h4: 'D' },
      { a1: 'L', c1: 'l', h8: 'D', f8: 'd' },
    ];
    for (const left of boards) expect(damaDrawLimit(board(left), 2)).toBe(26);
    expect(damaDrawLimit(board({ a1: 'L', h8: 'D' }), 2)).toBe(0);
    const early = move(position(pieces, { pliesSinceProgress: 24 }), 'light', ['a3', 'b4']);
    expect(early.state.game).toMatchObject({ result: null, pliesSinceProgress: 25 });
    const last = move(position(pieces, { pliesSinceProgress: 25 }), 'light', ['a3', 'b4']);
    expect(last.state.game).toMatchObject({ result: 'DRAW', finishReason: 'DRAW_RULE' });
  });

  const NOW = 1_000_000;
  const act = (
    state: DamaMatchRuntimeState,
    playerId: string,
    type: 'DRAW_OFFER' | 'DRAW_ACCEPT' | 'DRAW_DECLINE',
    { now = NOW, expectedVersion = state.game.version } = {},
  ) =>
    executeDamaCommand(
      state,
      { type, commandId: `d${state.game.version}`, playerId, expectedVersion },
      now,
    );
  /** 7 pieces left: not a small ending. */
  const more = { ...pieces, e1: 'l', a7: 'd', c7: 'd' } as const;
  const near = (plies = 6, left: Record<string, DamaCell> = pieces) =>
    position(left, { pliesSinceProgress: plies });

  it('can be offered from 10 moves each before the draw, on either turn', () => {
    expect(() => act(near(5, more), 'light', 'DRAW_OFFER')).toThrow('DAMA_DRAW_NOT_AVAILABLE');
    expect(act(near(6, more), 'light', 'DRAW_OFFER').state.game.drawOffer?.by).toBe('light');
    for (const player of ['light', 'dark']) {
      const { state, events } = act(near(), player, 'DRAW_OFFER');
      expect(state.game).toMatchObject({ result: null, currentPlayerId: 'light' });
      expect(events).toEqual([expect.objectContaining({ type: 'DRAW_OFFERED', playerId: player })]);
    }
  });

  it('can be offered at once with 6 pieces or less and a king on both sides', () => {
    expect(act(near(0), 'light', 'DRAW_OFFER').state.game.drawOffer?.by).toBe('light');
    const noKing = { ...pieces, a3: 'l' } as const;
    expect(() => act(near(0, noKing), 'light', 'DRAW_OFFER')).toThrow('DAMA_DRAW_NOT_AVAILABLE');
  });

  it('accepted: a draw with no winner', () => {
    const offered = act(near(), 'light', 'DRAW_OFFER').state;
    expect(() => act(offered, 'light', 'DRAW_ACCEPT')).toThrow('DAMA_DRAW_OFFER_GONE');
    const { state, events } = act(offered, 'dark', 'DRAW_ACCEPT');
    expect(state.game).toMatchObject({
      result: 'DRAW',
      finishReason: 'DRAW_AGREED',
      winnerOrder: [],
      drawOffer: null,
    });
    expect(events.map((event) => event.type)).toEqual(['DRAW_ACCEPTED', 'MATCH_FINISHED']);
  });

  it('two crossing offers are an agreement', () => {
    const offered = act(near(), 'light', 'DRAW_OFFER').state;
    const crossed = act(offered, 'dark', 'DRAW_OFFER', { expectedVersion: 0 });
    expect(crossed.state.game.finishReason).toBe('DRAW_AGREED');
  });

  it('refused, run out, or answered with a move: the game goes on', () => {
    const offered = act(near(), 'light', 'DRAW_OFFER').state;
    const refused = act(offered, 'dark', 'DRAW_DECLINE').state;
    expect(refused.game).toMatchObject({ result: null, drawOffer: null });
    expect(() => act(refused, 'dark', 'DRAW_ACCEPT')).toThrow('DAMA_DRAW_OFFER_GONE');
    expect(() => act(offered, 'dark', 'DRAW_ACCEPT', { now: NOW + 12_001 })).toThrow(
      'DAMA_DRAW_OFFER_GONE',
    );
    // The offerer's own quiet move keeps it open; the opponent's ends it.
    const mine = move(offered, 'light', ['a3', 'b4']).state;
    expect(mine.game.drawOffer?.by).toBe('light');
    expect(move(mine, 'dark', ['h8', 'g7']).state.game.drawOffer).toBeNull();
    // So does a man's step, which starts the count again.
    expect(move(offered, 'light', ['c1', 'd2']).state.game.drawOffer).toBeNull();
  });

  it('an accept must have seen the offer', () => {
    const offered = act(near(), 'light', 'DRAW_OFFER').state;
    expect(() => act(offered, 'dark', 'DRAW_ACCEPT', { expectedVersion: 0 })).toThrow(
      'DAMA_DRAW_OFFER_GONE',
    );
  });

  it('a move sent just before an offer arrived still counts, one for an old board does not', () => {
    const offered = act(near(), 'dark', 'DRAW_OFFER').state;
    const command = { type: 'MOVE' as const, commandId: 'late', playerId: 'light' };
    const moved = executeDamaCommand(offered, {
      ...command,
      expectedVersion: 0,
      path: [sq('a3'), sq('b4')],
    }).state;
    expect(moved.game).toMatchObject({ version: 2, boardVersion: 2, currentPlayerId: 'dark' });
    expect(() =>
      executeDamaCommand(moved, {
        ...command,
        playerId: 'dark',
        expectedVersion: 1,
        path: [sq('h8'), sq('g7')],
      }),
    ).toThrow('MATCH_VERSION_CONFLICT');
  });

  it('3 offers at most, 3 own moves apart', () => {
    const again = (count: number, ply: number) =>
      position(pieces, {
        pliesSinceProgress: 10,
        plyCount: 50,
        drawOffers: { light: { count, ply } },
      });
    expect(() => act(again(1, 45), 'light', 'DRAW_OFFER')).toThrow('DAMA_DRAW_TOO_MANY');
    expect(act(again(2, 44), 'light', 'DRAW_OFFER').state.game.drawOffers?.light.count).toBe(3);
    expect(() => act(again(3, 20), 'light', 'DRAW_OFFER')).toThrow('DAMA_DRAW_TOO_MANY');
  });

  it('older matches have no offers', () => {
    expect(() => act(before(pieces, 15), 'light', 'DRAW_OFFER')).toThrow('DAMA_DRAW_NOT_AVAILABLE');
  });
});
