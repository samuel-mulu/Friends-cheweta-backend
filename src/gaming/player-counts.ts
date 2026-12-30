import { DAMA_FREE_CAPTURE_BASE, DAMA_RULES_VERSIONS } from '../games/dama/domain/dama.types';
import { KARTA_V1 } from '../games/karta/karta.types';
import { LUDO_RULES_VERSIONS } from '../games/ludo/domain/ludo.rules';

/**
 * Player counts per game: the one place that says which tables exist.
 *
 * - Ludo: 2, 3 or 4 players in one match (3–4 fill automatically).
 * - Karta: a 1v1 match, or a room of up to 4 seats (KARTA_TABLE_V1) whose
 *   every round is a 1v1 match.
 * - Dama: 1v1 only.
 */
export const PLAYER_COUNTS: Record<string, readonly number[]> = {
  LUDO: [2, 3, 4],
  KARTA: [2, 3, 4],
  DAMA: [2],
};

/**
 * Rooms players make themselves (no admin stake per size): the sizes each
 * game offers. A room's stake is made from the game's 1v1 stake of the same
 * type the first time someone picks that size and amount.
 */
export const ROOM_SIZES: Record<string, readonly number[]> = {
  LUDO: [3, 4],
};

export function isRoomSize(gameCode: string, playerCount: number): boolean {
  return ROOM_SIZES[gameCode]?.includes(playerCount) ?? false;
}

/**
 * The rules a stake (catalog or custom) may use, per game: the types players
 * pick from. Karta rooms play on their own hidden mode, never on a stake.
 */
export const STAKE_RULES: Record<string, readonly string[]> = {
  LUDO: LUDO_RULES_VERSIONS,
  DAMA: DAMA_RULES_VERSIONS,
  KARTA: [KARTA_V1],
};

export const ALL_STAKE_RULES: readonly string[] = Object.values(STAKE_RULES).flat();

export function isStakeRules(gameCode: string, rulesVersion: string): boolean {
  return STAKE_RULES[gameCode]?.includes(rulesVersion) ?? false;
}

/**
 * Rules players can pick without an admin stake of their own, and the rules
 * whose stakes theirs are modelled on (Dama free capture: the same type).
 */
export const STAKE_RULES_BASE: Readonly<Record<string, string>> = DAMA_FREE_CAPTURE_BASE;

/** Player counts of a stake the admin makes (bigger Ludo and Karta games are rooms). */
export const STAKE_PLAYER_COUNTS: Record<string, readonly number[]> = {
  LUDO: [2, 3, 4],
  KARTA: [2],
  DAMA: [2],
};

/** Karta room: winner stays as starter, every round pays at once. */
export const KARTA_TABLE_RULES = 'KARTA_TABLE_V1';

export function supportsPlayerCount(gameCode: string, playerCount: number): boolean {
  return PLAYER_COUNTS[gameCode]?.includes(playerCount) ?? false;
}

/** A Karta room mode (`KARTA_TABLE_V1`): `playerCount` is the seat limit, rounds are 1v1. */
export function isKartaTable(rulesVersion: string): boolean {
  return rulesVersion === KARTA_TABLE_RULES;
}

/** Players in one match of this mode. */
export function playersPerMatch(mode: { rulesVersion: string; playerCount: number }): number {
  return isKartaTable(mode.rulesVersion) ? 2 : mode.playerCount;
}

/** A mode whose players gather automatically (no 1v1 challenge, invite or rematch). */
export function isAutoTable(mode: { rulesVersion: string; playerCount: number }): boolean {
  return playersPerMatch(mode) > 2;
}
