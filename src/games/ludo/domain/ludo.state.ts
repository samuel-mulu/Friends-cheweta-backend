import { LUDO_BASE_PROGRESS } from './ludo.board';
import { LUDO_COLORS, colorWishesFit, isLudoColor } from './ludo.colors';
import { LUDO_CLASSIC_V3, LudoRulesVersion, rulesFor } from './ludo.rules';
import {
  LudoColor,
  LudoGameState,
  LudoMatchPhase,
  LudoPlayerState,
  LudoTokenState,
  LudoTurnPhase,
} from './ludo.types';

/**
 * Written to `Match.ruleset` for every new Ludo match, for audit only: these
 * are the only turn rules the engine plays (one normal roll per turn, only a
 * six brings a token out, a six is likelier after turns without one, see
 * ludo.entry-odds.ts). Older rows may hold TRADITIONAL_ENTRY_HELP (help until
 * the first token is out), TRADITIONAL (no help), LEGACY (three yard tries) or
 * nothing; they no longer select any gameplay.
 */
export const LUDO_TURN_RULES = 'TRADITIONAL_SIX_HELP';

/** No unfinished token on the board, at least one still in the yard (finished ones don't count). */
export function isAllInYard(player: Pick<LudoPlayerState, 'tokens'>): boolean {
  return (
    player.tokens.some((token) => token.state === LudoTokenState.BASE) &&
    player.tokens.every(
      (token) => token.state === LudoTokenState.BASE || token.state === LudoTokenState.FINISHED,
    )
  );
}

/** Tokens needed to finish; old states without the field need all four. */
export function tokensToWinOf(state: Pick<LudoGameState, 'tokensToWin'>): number {
  return state.tokensToWin ?? LUDO_CLASSIC_V3.tokensPerPlayer;
}

export function isValidTokensToWin(value: unknown): value is number {
  return (
    Number.isInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= LUDO_CLASSIC_V3.tokensPerPlayer
  );
}

export type LudoMatchOptions = {
  /** First to N tokens home (1-4). Default: all four. */
  tokensToWin?: number;
  /**
   * Each player's colour, in the same order as the user ids (decided when the
   * match was created: drawn at random or agreed). Absent or invalid: the
   * classic seat order (older matches).
   */
  colors?: readonly (string | null | undefined)[];
};

/** The classic colours by seat (matches from before colours were stored). */
export function colorsForPlayerCount(count: number): LudoColor[] {
  if (count === 2) return [LudoColor.RED, LudoColor.YELLOW];
  if (count === 3) return [LudoColor.RED, LudoColor.GREEN, LudoColor.YELLOW];
  if (count === 4) return [LudoColor.RED, LudoColor.GREEN, LudoColor.YELLOW, LudoColor.BLUE];
  throw new RangeError('Ludo requires 2 to 4 players.');
}

export function createInitialLudoState(
  matchId: string,
  userIds: string[],
  rulesVersion: LudoRulesVersion = LUDO_CLASSIC_V3.version,
  options: LudoMatchOptions = {},
): LudoGameState {
  if (!matchId.trim()) throw new Error('matchId is required.');
  const tokensToWin = options.tokensToWin ?? LUDO_CLASSIC_V3.tokensPerPlayer;
  if (!isValidTokensToWin(tokensToWin)) throw new RangeError('tokensToWin must be 1 to 4.');
  if (new Set(userIds).size !== userIds.length) throw new Error('Ludo players must be unique.');
  if (userIds.length < LUDO_CLASSIC_V3.minPlayers || userIds.length > LUDO_CLASSIC_V3.maxPlayers) {
    throw new RangeError('Ludo requires 2 to 4 players.');
  }

  const given = options.colors;
  const agreed =
    given !== undefined &&
    given.length === userIds.length &&
    given.every(isLudoColor) &&
    colorWishesFit(given, userIds.length);
  const colors = agreed ? (given as LudoColor[]) : colorsForPlayerCount(userIds.length);
  const unordered: LudoPlayerState[] = userIds.map((userId, playerIndex) => {
    const color = colors[playerIndex];
    return {
      userId,
      color,
      tokens: Array.from({ length: LUDO_CLASSIC_V3.tokensPerPlayer }, (_, index) => ({
        id: `${color}-${index + 1}`,
        ownerId: userId,
        color,
        state: LudoTokenState.BASE,
        progress: LUDO_BASE_PROGRESS,
      })),
    };
  });

  // Turns go clockwise around the board (red, green, yellow, blue), whoever
  // sits where.
  const players = [...unordered].sort(
    (a, b) => LUDO_COLORS.indexOf(a.color) - LUDO_COLORS.indexOf(b.color),
  );

  return {
    rulesVersion,
    matchId,
    version: 0,
    phase: LudoMatchPhase.PRE_GAME,
    turnPhase: LudoTurnPhase.START_ROLL,
    players,
    currentPlayerId: null,
    diceValue: null,
    consecutiveSixes: 0,
    legalTokenIds: [],
    winnerOrder: [],
    tokensToWin,
    openStacks: true,
    ...(rulesFor(rulesVersion).missedCaptureLoses ? { crowningExcusesMiss: true as const } : {}),
    sixHelp: {
      misses: Object.fromEntries(players.map((player) => [player.userId, 0])),
      out: [],
      bonus: false,
    },
  };
}
