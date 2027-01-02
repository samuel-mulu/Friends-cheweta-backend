import { DamaFinishReason, DamaGameState, DamaMove, DamaResult } from '../domain';

export enum DamaRuntimeEventType {
  PIECE_MOVED = 'PIECE_MOVED',
  TURN_STARTED = 'TURN_STARTED',
  /** Claim rules: the piece that missed its capture is taken off. */
  PIECE_CLAIMED = 'PIECE_CLAIMED',
  /** Claim rules: that piece had missed nothing. */
  CLAIM_FAILED = 'CLAIM_FAILED',
  /** Draw by agreement: offered, refused, accepted (MATCH_FINISHED follows). */
  DRAW_OFFERED = 'DRAW_OFFERED',
  DRAW_DECLINED = 'DRAW_DECLINED',
  DRAW_ACCEPTED = 'DRAW_ACCEPTED',
  PLAYER_RESIGNED = 'PLAYER_RESIGNED',
  MATCH_FINISHED = 'MATCH_FINISHED',
}

/** `state.game` is what stores, timers and players read. */
export type DamaMatchRuntimeState = {
  game: DamaGameState;
  /** Never sent to players (`publicState` and match history leave it out). */
  secret?: {
    /** Claim rules: where the pieces stand that missed the last move's best capture. */
    missed: number[];
  };
};

export type DamaRuntimeEvent = {
  type: DamaRuntimeEventType;
  matchId: string;
  version: number;
  playerId?: string;
  /** PIECE_MOVED */
  move?: DamaMove;
  promoted?: boolean;
  /** PIECE_CLAIMED, CLAIM_FAILED */
  square?: number;
  /** PIECE_MOVED, PIECE_CLAIMED (new matches): the draw limit after this move (see `damaDrawLimit`). */
  drawLimit?: number;
  /** DRAW_OFFERED: when the offer runs out. */
  expiresAtMs?: number;
  /** TURN_STARTED, PIECE_CLAIMED: what the player to move may play. */
  legalMoves?: DamaMove[];
  /** MATCH_FINISHED */
  winnerOrder?: string[];
  result?: DamaResult;
  reason?: DamaFinishReason;
};

type CommandBase = {
  commandId: string;
  playerId: string;
  expectedVersion: number;
};

export type DamaMoveCommand = CommandBase & {
  type: 'MOVE';
  /** Start square followed by every landing square (multi-captures included). */
  path: number[];
};

export type DamaResignCommand = CommandBase & {
  type: 'RESIGN';
};

/** Claim rules: "this piece missed a capture", before the player's own move. */
export type DamaClaimCommand = CommandBase & {
  type: 'CLAIM';
  square: number;
};

/** Draw by agreement: offer one, or answer the opponent's. On anyone's turn. */
export type DamaDrawCommand = CommandBase & {
  type: 'DRAW_OFFER' | 'DRAW_ACCEPT' | 'DRAW_DECLINE';
};

export type DamaRuntimeCommand =
  DamaMoveCommand | DamaClaimCommand | DamaDrawCommand | DamaResignCommand;

export type DamaRuntimeResult = {
  commandId: string;
  state: DamaMatchRuntimeState;
  events: DamaRuntimeEvent[];
};
