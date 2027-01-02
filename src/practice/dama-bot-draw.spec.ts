import { DamaCell, boardFrom } from '../games/dama/domain';
import { createDamaMatch } from '../games/dama/runtime';
import { decideDamaBotDraw } from './dama-bot-driver.service';
import { PracticeLevel } from './practice.constants';

describe('the computer answers a draw offer', () => {
  const levels = new Map<string, PracticeLevel>([['bot', 'NORMAL']]);
  const offeredBy = (by: string, pieces: Record<number, DamaCell>) => {
    const { game } = createDamaMatch('m1', 'person', 'bot');
    return {
      game: {
        ...game,
        board: boardFrom(pieces),
        drawOffer: { by, version: 1, expiresAtMs: 1000 },
      },
    };
  };

  it('agrees when even or behind, refuses when ahead', () => {
    const even = offeredBy('person', { 0: 'L', 63: 'D' });
    expect(decideDamaBotDraw(even, levels, 500)).toEqual({ playerId: 'bot', type: 'DRAW_ACCEPT' });
    const ahead = offeredBy('person', { 0: 'L', 63: 'D', 61: 'd' });
    expect(decideDamaBotDraw(ahead, levels, 500)?.type).toBe('DRAW_DECLINE');
  });

  it('says nothing to a late offer, or between two people', () => {
    const even = offeredBy('person', { 0: 'L', 63: 'D' });
    expect(decideDamaBotDraw(even, levels, 1001)).toBeNull();
    expect(decideDamaBotDraw(even, new Map(), 500)).toBeNull();
  });
});
