import { randomInt } from 'node:crypto';
import { LudoColor } from './ludo.types';

/**
 * Who plays which Ludo colour.
 *
 * Two ways, chosen per player:
 * - Random (no wish): the server draws the colour at match creation.
 * - Custom (a wish): the player asked for a colour before committing; joining
 *   or accepting at those terms is the agreement, and the server keeps it.
 *
 * Fairness: in 1v1 the two players always sit in opposite corners (red with
 * yellow, green with blue), so neither starts right behind the other.
 *
 * Three players: always random, never chosen. One corner is empty, and the
 * player sitting clockwise right after it has a real edge (nobody behind
 * them on the track). Letting players pick would let them pick that seat, so
 * the server draws every colour (and with it the empty corner) for every
 * match, rematches included.
 */

/** Clockwise around the board: the order turns go in. */
export const LUDO_COLORS: readonly LudoColor[] = [
  LudoColor.RED,
  LudoColor.GREEN,
  LudoColor.YELLOW,
  LudoColor.BLUE,
];

/** The corner across the board. */
export const OPPOSITE_COLOR: Readonly<Record<LudoColor, LudoColor>> = {
  [LudoColor.RED]: LudoColor.YELLOW,
  [LudoColor.YELLOW]: LudoColor.RED,
  [LudoColor.GREEN]: LudoColor.BLUE,
  [LudoColor.BLUE]: LudoColor.GREEN,
};

export type ColorWish = LudoColor | undefined;

/** Can players choose their colour at this table size? Not with three (see above). */
export function playersChooseColors(seats: number): boolean {
  return seats !== 3;
}

export function isLudoColor(value: unknown): value is LudoColor {
  return typeof value === 'string' && (LUDO_COLORS as readonly string[]).includes(value);
}

/** A stored or sent wish back to a colour ('' / unknown: random). */
export function toColorWish(value: unknown): ColorWish {
  return isLudoColor(value) ? value : undefined;
}

/**
 * Can these wishes share one match of [seats] players? No colour twice, and
 * in 1v1 two wishes must be opposite corners. Random (undefined) fits anything
 * (at three players wishes are not used, so only the no-repeat check applies).
 */
export function colorWishesFit(wishes: readonly ColorWish[], seats: number): boolean {
  const chosen = wishes.filter(isLudoColor);
  if (new Set(chosen).size !== chosen.length) return false;
  if (!playersChooseColors(seats)) return true;
  if (seats === 2 && chosen.length === 2) return OPPOSITE_COLOR[chosen[0]] === chosen[1];
  return true;
}

/**
 * The final colours, in seat order. Wishes are kept in seat order (a later
 * one that no longer fits becomes random); everything else is drawn with a
 * secure random number. 1v1: always an opposite pair. Three players: wishes
 * are ignored and every colour is drawn, so the empty corner is random too.
 */
export function assignLudoColors(
  wishes: readonly ColorWish[],
  seats: number,
  pick: (max: number) => number = randomInt,
): LudoColor[] {
  if (seats < 2 || seats > 4) throw new RangeError('Ludo requires 2 to 4 players.');
  const wish = (seat: number) =>
    playersChooseColors(seats) ? toColorWish(wishes[seat]) : undefined;

  if (seats === 2) {
    const first = wish(0);
    if (first) return [first, OPPOSITE_COLOR[first]];
    const second = wish(1);
    if (second) return [OPPOSITE_COLOR[second], second];
    const pair = pick(2) === 0 ? LudoColor.RED : LudoColor.GREEN;
    return pick(2) === 0 ? [pair, OPPOSITE_COLOR[pair]] : [OPPOSITE_COLOR[pair], pair];
  }

  const result: ColorWish[] = [];
  for (let seat = 0; seat < seats; seat += 1) {
    const color = wish(seat);
    result.push(color && !result.includes(color) ? color : undefined);
  }
  const free = LUDO_COLORS.filter((color) => !result.includes(color));
  return result.map((color) => {
    if (color) return color;
    const [drawn] = free.splice(pick(free.length), 1);
    return drawn;
  });
}

/** One corner clockwise: red → green → yellow → blue → red. */
export function nextColor(color: LudoColor): LudoColor {
  return LUDO_COLORS[(LUDO_COLORS.indexOf(color) + 1) % LUDO_COLORS.length];
}

/**
 * A rematch's colours: every player moves one corner clockwise, so over a
 * few games everyone plays from every corner. Rotating all players together
 * keeps 1v1 in opposite corners and never gives two players one colour.
 * [previous] is each player's last colour (null for matches from before
 * colours were stored: [classic] fills those in).
 * Not used for three players: their rematch is drawn afresh at match
 * creation (rotating all three together would keep the empty corner in the
 * same place relative to the players, so the same player would sit right
 * after it again).
 */
export function rotateColors(
  previous: readonly (string | null | undefined)[],
  classic: readonly LudoColor[],
): LudoColor[] {
  const known = previous.every(isLudoColor) && colorWishesFit(previous, previous.length);
  const from = known ? (previous as LudoColor[]) : classic;
  return from.map(nextColor);
}
