import {
  DAMA_ET_CLAIM_V1,
  DAMA_ET_FORWARD_CLAIM_V1,
  DAMA_ET_FREE_V1,
  DamaColor,
  DamaPhase,
  DamaRulesVersion,
  damaDrawLimit,
} from '../domain';
import { DAMA_GAME } from '../../../realtime/dama/dama.definition';
import { decideDamaBotClaim, decideDamaBotMove } from '../../../practice/dama-bot-driver.service';
import { executeDamaCommand } from './dama.match-runtime';
import { DamaMatchRuntimeState } from './dama.runtime.types';

const sq = (name: string) => (Number(name[1]) - 1) * 8 + (name.charCodeAt(0) - 97);

function position(
  pieces: Record<string, string>,
  rulesVersion: DamaRulesVersion = DAMA_ET_CLAIM_V1,
): DamaMatchRuntimeState {
  const cells = Array.from({ length: 64 }, () => '.');
  for (const [name, cell] of Object.entries(pieces)) cells[sq(name)] = cell;
  const board = cells.join('');
  return {
    game: {
      matchId: 'm1',
      rulesVersion,
      version: 5,
      phase: DamaPhase.PLAYING,
      players: [
        { userId: 'light', color: DamaColor.LIGHT },
        { userId: 'dark', color: DamaColor.DARK },
      ],
      board,
      currentPlayerId: 'light',
      plyCount: 5,
      pliesSinceProgress: 0,
      drawLimit: damaDrawLimit(board),
      lastMove: null,
      claimOpen: false,
      winnerOrder: [],
      result: null,
      finishReason: null,
    },
    secret: { missed: [] },
  };
}

const act = (state: DamaMatchRuntimeState, playerId: string, body: object) =>
  executeDamaCommand(state, {
    commandId: `c${state.game.version}`,
    playerId,
    expectedVersion: state.game.version,
    ...body,
  } as never);
const move = (state: DamaMatchRuntimeState, playerId: string, ...path: string[]) =>
  act(state, playerId, { type: 'MOVE', path: path.map(sq) });
const claim = (state: DamaMatchRuntimeState, playerId: string, square: string) =>
  act(state, playerId, { type: 'CLAIM', square: sq(square) });

// c3 can take d4; a1 can step to b2. h8 keeps Dark in the game.
const ONE = { c3: 'l', a1: 'l', d4: 'd', h8: 'd' };
// c3 can take d4 then f6.
const TWO = { c3: 'l', d4: 'd', f6: 'd', a7: 'd' };

describe('Dama: claiming a missed capture', () => {
  it('takes off the piece that did not capture; the claimer still moves', () => {
    const missed = move(position(ONE), 'light', 'a1', 'b2').state;
    expect(missed.game.claimOpen).toBe(true);
    const { state, events } = claim(missed, 'dark', 'c3');
    expect(state.game.board[sq('c3')]).toBe('.');
    expect(state.game.currentPlayerId).toBe('dark');
    expect(events.map((e) => e.type)).toEqual(['PIECE_CLAIMED']);
    expect(events[0].legalMoves!.length).toBeGreaterThan(0);
    expect(move(state, 'dark', 'd4', 'e3').state.game.currentPlayerId).toBe('light');
  });

  it('claims the piece that stopped early where it landed, and keeps what it took', () => {
    const missed = move(position(TWO), 'light', 'c3', 'e5').state;
    expect(missed.secret).toEqual({ missed: [sq('e5')] });
    const { state } = claim(missed, 'dark', 'e5');
    expect(state.game.phase).toBe(DamaPhase.FINISHED); // it was Light's last piece
    expect(state.game.winnerOrder[0]).toBe('dark');
    expect(state.game.board[sq('d4')]).toBe('.');
  });

  it('taking fewer with one piece while another could take more is a miss of that other', () => {
    const start = position({ ...TWO, a5: 'l', b6: 'd', a7: '.' });
    const { state } = move(start, 'light', 'a5', 'c7');
    expect(state.secret).toEqual({ missed: [sq('c3')] });
    expect(() => claim(state, 'dark', 'c3')).not.toThrow();
  });

  it('taking the most leaves nothing to claim; a wrong claim uses the one try', () => {
    const full = move(position(TWO), 'light', 'c3', 'e5', 'g7').state;
    expect(full.secret).toEqual({ missed: [] });
    expect(full.game.claimOpen).toBe(true); // it does not tell
    const wrong = claim(full, 'dark', 'g7');
    expect(wrong.events.map((e) => e.type)).toEqual(['CLAIM_FAILED']);
    expect(wrong.state.game.board).toBe(full.game.board);
    expect(wrong.state.game.currentPlayerId).toBe('dark');
    expect(() => claim(wrong.state, 'dark', 'g7')).toThrow('DAMA_CLAIM_CLOSED');
  });

  it('is gone once the opponent has moved', () => {
    const missed = move(position(ONE), 'light', 'a1', 'b2').state;
    const later = move(missed, 'dark', 'd4', 'e3').state; // walked away, unnoticed
    expect(later.secret!.missed).not.toContain(sq('c3'));
    expect(() => claim(later, 'dark', 'c3')).toThrow('NOT_PLAYER_TURN');
    const third = move(later, 'light', 'b2', 'a3').state;
    expect(third.secret).toEqual({ missed: [] });
    expect(claim(third, 'dark', 'c3').events[0].type).toBe('CLAIM_FAILED');
  });

  it('refuses my own piece, an empty square, my own first move and other rules', () => {
    const missed = move(position(ONE), 'light', 'a1', 'b2').state;
    expect(() => claim(missed, 'dark', 'd4')).toThrow('DAMA_CLAIM_NOT_A_PIECE');
    expect(() => claim(missed, 'dark', 'e1')).toThrow('DAMA_CLAIM_NOT_A_PIECE');
    expect(() => claim(position(ONE), 'light', 'd4')).toThrow('DAMA_CLAIM_CLOSED');
    const free = position(ONE, DAMA_ET_FREE_V1);
    delete free.game.claimOpen;
    delete free.secret;
    const after = move(free, 'light', 'a1', 'b2').state;
    expect(after.game.claimOpen).toBeUndefined();
    expect(() => claim(after, 'dark', 'c3')).toThrow('DAMA_CLAIM_CLOSED');
  });

  it('forward-only men: a backward jump is not a miss', () => {
    const pieces = { e5: 'l', a1: 'l', d4: 'd', h8: 'd' };
    const forward = move(position(pieces, DAMA_ET_FORWARD_CLAIM_V1), 'light', 'a1', 'b2').state;
    expect(forward.secret).toEqual({ missed: [] });
    const both = move(position(pieces), 'light', 'a1', 'b2').state;
    expect(both.secret).toEqual({ missed: [sq('e5')] });
  });

  it('passes the turn when the claim leaves the claimer no move', () => {
    // Dark's man on b2 is blocked in front; it could only take c3 behind it.
    const start = position({ a1: 'l', c1: 'l', c3: 'l', b2: 'd' });
    start.game.currentPlayerId = 'dark';
    start.game.claimOpen = true;
    start.secret = { missed: [sq('c3')] };
    const { state, events } = claim(start, 'dark', 'c3');
    expect(events.map((e) => e.type)).toEqual(['PIECE_CLAIMED', 'TURN_STARTED']);
    expect(state.game.currentPlayerId).toBe('light');
  });

  it('never tells players: public state and time-outs', () => {
    const missed = move(position(ONE), 'light', 'a1', 'b2');
    expect(JSON.stringify(DAMA_GAME.publicState(missed.state))).not.toContain('missed');
    expect(JSON.stringify(missed.events)).not.toContain('missed');
    // Time ran out: the server plays the full capture.
    expect(DAMA_GAME.autoCommand(position(TWO), 'light')).toEqual({
      type: 'MOVE',
      path: ['c3', 'e5', 'g7'].map(sq),
    });
    expect(DAMA_GAME.keepsClock!(claim(missed.state, 'dark', 'c3').state)).toBe(true);
    expect(DAMA_GAME.keepsClock!(missed.state)).toBe(false);
  });

  it('practice: the hard bot always notices and never misses', () => {
    const levels = new Map([
      ['dark', 'HARD' as const],
      ['light', 'HARD' as const],
    ]);
    const missed = move(position(ONE), 'light', 'a1', 'b2').state;
    expect(decideDamaBotClaim(missed, levels)).toEqual({ playerId: 'dark', square: sq('c3') });
    expect(decideDamaBotMove(position(TWO), levels)!.move.captured).toHaveLength(2);
    const nothing = move(position(TWO), 'light', 'c3', 'e5', 'g7').state;
    expect(decideDamaBotClaim(nothing, levels)).toBeNull();
  });
});
