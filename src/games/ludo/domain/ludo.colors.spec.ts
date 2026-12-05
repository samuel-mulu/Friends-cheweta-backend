import { assignLudoColors, colorWishesFit, OPPOSITE_COLOR, rotateColors } from './ludo.colors';
import { createInitialLudoState } from './ludo.state';
import { LudoColor } from './ludo.types';

const { RED, GREEN, YELLOW, BLUE } = LudoColor;

describe('Ludo colours', () => {
  it('1v1 always sits in opposite corners', () => {
    for (let i = 0; i < 200; i += 1) {
      const [a, b] = assignLudoColors([undefined, undefined], 2);
      expect(OPPOSITE_COLOR[a]).toBe(b);
    }
  });

  it('random draws every pairing and both sides', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 400; i += 1)
      seen.add(assignLudoColors([undefined, undefined], 2).join('-'));
    expect(seen).toEqual(new Set(['RED-YELLOW', 'YELLOW-RED', 'GREEN-BLUE', 'BLUE-GREEN']));
  });

  it('keeps a wish and gives the other player the corner across', () => {
    expect(assignLudoColors([GREEN, undefined], 2)).toEqual([GREEN, BLUE]);
    expect(assignLudoColors([undefined, YELLOW], 2)).toEqual([RED, YELLOW]);
  });

  it('4-player rooms keep every distinct wish and draw the rest from the free colours', () => {
    for (let i = 0; i < 100; i += 1) {
      const colors = assignLudoColors([BLUE, undefined, RED, undefined], 4);
      expect(colors[0]).toBe(BLUE);
      expect(colors[2]).toBe(RED);
      expect([GREEN, YELLOW]).toContain(colors[1]);
      expect(new Set(colors).size).toBe(4);
      const four = assignLudoColors([undefined, YELLOW, undefined, undefined], 4);
      expect(new Set(four).size).toBe(4);
      expect(four[1]).toBe(YELLOW);
    }
  });

  it('a repeated wish never gives two players one colour', () => {
    const colors = assignLudoColors([RED, RED, undefined, undefined], 4);
    expect(colors[0]).toBe(RED);
    expect(new Set(colors).size).toBe(4);
  });

  it('3 players: wishes are ignored; unique colours, and every empty corner and seating occurs', () => {
    const empty = new Map<LudoColor, number>();
    const layouts = new Set<string>();
    const N = 6000;
    for (let i = 0; i < N; i += 1) {
      const colors = assignLudoColors([RED, GREEN, YELLOW], 3);
      expect(new Set(colors).size).toBe(3);
      const missing = [RED, GREEN, YELLOW, BLUE].find((c) => !colors.includes(c))!;
      empty.set(missing, (empty.get(missing) ?? 0) + 1);
      layouts.add(colors.join('-'));
    }
    expect(layouts.size).toBe(24); // 4 empty corners x 6 seatings
    for (const c of [RED, GREEN, YELLOW, BLUE]) {
      const share = (empty.get(c) ?? 0) / N;
      expect(share).toBeGreaterThan(0.2);
      expect(share).toBeLessThan(0.3);
    }
  });

  it('3 players: any wishes "fit" (they are not used); repeats still do not', () => {
    expect(colorWishesFit([RED, GREEN, YELLOW], 3)).toBe(true);
    expect(colorWishesFit([RED, undefined, RED], 3)).toBe(false);
  });

  it('knows which wishes can share a match', () => {
    expect(colorWishesFit([RED, YELLOW], 2)).toBe(true);
    expect(colorWishesFit([RED, GREEN], 2)).toBe(false); // side by side: unfair in 1v1
    expect(colorWishesFit([RED, RED], 2)).toBe(false);
    expect(colorWishesFit([RED, undefined], 2)).toBe(true);
    expect(colorWishesFit([RED, GREEN, undefined], 3)).toBe(true);
    expect(colorWishesFit([BLUE, undefined, BLUE], 4)).toBe(false);
  });

  it('the game uses the given colours and turns go clockwise around the board', () => {
    const state = createInitialLudoState('m1', ['a', 'b', 'c'], undefined, {
      colors: [BLUE, RED, GREEN],
    });
    expect(state.players.map((p) => [p.userId, p.color])).toEqual([
      ['b', RED],
      ['c', GREEN],
      ['a', BLUE],
    ]);
    expect(state.players.find((p) => p.userId === 'a')!.tokens.every((t) => t.color === BLUE)).toBe(
      true,
    );
  });

  it('older matches without colours keep the classic seat order', () => {
    const state = createInitialLudoState('m1', ['a', 'b'], undefined, { colors: [null, null] });
    expect(state.players.map((p) => p.color)).toEqual([RED, YELLOW]);
  });

  it('a rematch moves everyone one corner clockwise; 1v1 stays across', () => {
    expect(rotateColors([RED, YELLOW], [RED, YELLOW])).toEqual([GREEN, BLUE]);
    expect(rotateColors([BLUE, GREEN], [RED, YELLOW])).toEqual([RED, YELLOW]);
    expect(rotateColors([RED, GREEN, YELLOW], [RED, GREEN, YELLOW])).toEqual([GREEN, YELLOW, BLUE]);
    expect(rotateColors([RED, GREEN, YELLOW, BLUE], [])).toEqual([GREEN, YELLOW, BLUE, RED]);
  });

  it('a match from before colours were stored rotates from the classic seats', () => {
    expect(rotateColors([null, null], [RED, YELLOW])).toEqual([GREEN, BLUE]);
    // A stored 1v1 that is not across (impossible today) is not trusted either.
    expect(rotateColors([RED, GREEN], [RED, YELLOW])).toEqual([GREEN, BLUE]);
  });
});
