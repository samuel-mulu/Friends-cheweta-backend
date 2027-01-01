import type { LudoRulesVersion } from './ludo.rules';

export enum LudoColor {
  RED = 'RED',
  GREEN = 'GREEN',
  YELLOW = 'YELLOW',
  BLUE = 'BLUE',
}

export enum LudoTokenState {
  BASE = 'BASE',
  ACTIVE = 'ACTIVE',
  HOME_PATH = 'HOME_PATH',
  FINISHED = 'FINISHED',
}

export enum LudoMatchPhase {
  PRE_GAME = 'PRE_GAME',
  PLAYING = 'PLAYING',
  FINISHED = 'FINISHED',
}

export enum LudoTurnPhase {
  START_ROLL = 'START_ROLL',
  WAITING_FOR_ROLL = 'WAITING_FOR_ROLL',
  WAITING_FOR_MOVE = 'WAITING_FOR_MOVE',
  COMPLETE = 'COMPLETE',
}

export type LudoToken = {
  id: string;
  ownerId: string;
  color: LudoColor;
  state: LudoTokenState;
  /**
   * Player-relative progress; thresholds come from `boardOf(state)`.
   * -1 = base, 0..trackLast = common track, homeStart..homeLast = home column,
   * finish = home. (V1/V2: 0..51 / 52..56 / 57. V3: 0..50 / 51..55 / 56.)
   */
  progress: number;
};

export type LudoPlayerState = {
  userId: string;
  color: LudoColor;
  tokens: LudoToken[];
};

export type LudoGameState = {
  rulesVersion: LudoRulesVersion;
  matchId: string;
  version: number;
  phase: LudoMatchPhase;
  turnPhase: LudoTurnPhase;
  players: LudoPlayerState[];
  currentPlayerId: string | null;
  diceValue: number | null;
  consecutiveSixes: number;
  legalTokenIds: string[];
  winnerOrder: string[];
  /**
   * Tokens a player must bring home to finish ("first to N home", 1-4).
   * Absent on states created before the option existed: read it with
   * `tokensToWinOf`, which treats absent as all four.
   */
  tokensToWin?: number;
  /**
   * @deprecated Drain only. Matches created before the one-roll cleanup
   * (December 2026) may still run with "three tries while all tokens are in
   * the yard" (3 here). New matches never set it (absent = one roll). Remove
   * with the yard-try branch in LudoMatchRuntime once no such match is live.
   */
  yardTries?: number;
  /** @deprecated Drain only: rolls missed this turn under [yardTries]. */
  yardMisses?: number;
  /**
   * "Forget to send back and you lose" only: bringing a token home (crowning
   * it) instead of capturing is not a miss. Absent on matches created before
   * 31 December 2026: there every other move than a capture loses.
   */
  crowningExcusesMiss?: true;
  /**
   * No walls: tokens standing together never block anyone. Others pass them and
   * may land on their square and stay. Two or more of one player together are
   * protected (only a lone token is sent back). Absent on matches created before
   * 1 January 2027: there two together are a blockade.
   */
  openStacks?: true;
  /**
   * More sixes (ludo.entry-odds.ts). Absent on matches created before it.
   */
  sixHelp?: LudoSixHelp;
  /**
   * @deprecated Drain only: matches created before [sixHelp]. Help to get the
   * first token out (ludo.entry-odds.ts): missed turns (capped) per player with no token out yet. A player's key goes away with
   * their first token out and never comes back. Absent on matches created
   * before this help existed: they keep a fair die for every roll.
   */
  entryMisses?: Record<string, number>;
};

/** What sets the odds of a six (ludo.entry-odds.ts). */
export type LudoSixHelp = {
  /** Turn-opening rolls since the player's last six (capped), per player. */
  misses: Record<string, number>;
  /** Players who have had a token out: for good, even if it is captured. */
  out: string[];
  /** The roll now due is an extra roll of the same turn: a fair die. */
  bonus: boolean;
};

/** Why a move or roll earned another roll. */
export type LudoBonusReason = 'SIX' | 'CAPTURE' | 'HOME';
