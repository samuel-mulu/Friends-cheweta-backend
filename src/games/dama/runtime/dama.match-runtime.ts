import {
  DAMA_DRAW_PLIES,
  DAMA_ET_V1,
  DamaColor,
  DamaFinishReason,
  DamaGameState,
  DamaMove,
  DamaPhase,
  DamaRulesVersion,
  DRAW_OFFERS_MAX,
  DRAW_OFFER_GAP_MOVES,
  DRAW_OFFER_GRACE_MS,
  DRAW_OFFER_MS,
  DRAW_RULES_AGREED,
  assertValidDamaState,
  EMPTY,
  captureIsFree,
  colorOf,
  countPieces,
  damaDrawCanBeOffered,
  damaDrawLimit,
  initialBoard,
  isKing,
  missedCaptureIsClaimable,
  opponentOf,
} from '../domain';
import { applyMove, legalMoves, sameMove } from '../engine';
import {
  DamaClaimCommand,
  DamaDrawCommand,
  DamaMatchRuntimeState,
  DamaMoveCommand,
  DamaResignCommand,
  DamaRuntimeCommand,
  DamaRuntimeEvent,
  DamaRuntimeEventType,
  DamaRuntimeResult,
} from './dama.runtime.types';

/**
 * A new match: `lightUserId` moves first. Color assignment is the caller's
 * choice; `rulesVersion` comes from the game mode (ታንከኛ by default).
 */
export function createDamaMatch(
  matchId: string,
  lightUserId: string,
  darkUserId: string,
  rulesVersion: DamaRulesVersion = DAMA_ET_V1,
): DamaMatchRuntimeState {
  const board = initialBoard();
  const game: DamaGameState = {
    matchId,
    rulesVersion,
    version: 0,
    phase: DamaPhase.PLAYING,
    players: [
      { userId: lightUserId, color: DamaColor.LIGHT },
      { userId: darkUserId, color: DamaColor.DARK },
    ],
    board,
    currentPlayerId: lightUserId,
    plyCount: 0,
    pliesSinceProgress: 0,
    drawLimit: damaDrawLimit(board, DRAW_RULES_AGREED),
    drawRules: DRAW_RULES_AGREED,
    drawOffer: null,
    drawOffers: {},
    boardVersion: 0,
    lastMove: null,
    ...(missedCaptureIsClaimable(rulesVersion) ? { claimOpen: false } : {}),
    winnerOrder: [],
    result: null,
    finishReason: null,
  };
  assertValidDamaState(game);
  return { game };
}

export function colorOfPlayer(game: DamaGameState, userId: string): DamaColor {
  const player = game.players.find((candidate) => candidate.userId === userId);
  if (!player) throw new Error('PLAYER_NOT_IN_MATCH');
  return player.color;
}

/** Moves available to the player whose turn it is (empty once finished). */
export function currentLegalMoves(state: DamaMatchRuntimeState): DamaMove[] {
  const { game } = state;
  if (game.phase !== DamaPhase.PLAYING || !game.currentPlayerId) return [];
  return legalMoves(game.board, colorOfPlayer(game, game.currentPlayerId), game.rulesVersion);
}

/**
 * [moves] a careful player chooses from: under claim rules only the captures
 * that take the most (nothing to claim), else all of them. Used by whatever
 * moves for someone (timeouts), so the server never makes a player lose a piece.
 */
export function carefulMoves(rules: DamaRulesVersion, moves: DamaMove[]): DamaMove[] {
  if (!missedCaptureIsClaimable(rules)) return moves;
  const most = mostCaptured(moves);
  return moves.filter((candidate) => candidate.captured.length === most);
}

function mostCaptured(moves: DamaMove[]): number {
  return moves.reduce((most, candidate) => Math.max(most, candidate.captured.length), 0);
}

/**
 * After [chosen]: where the pieces now stand that could have taken more. Empty
 * when it took the most there was.
 */
function missedBy(chosen: DamaMove, moves: DamaMove[]): number[] {
  const most = mostCaptured(moves);
  if (chosen.captured.length === most) return [];
  const from = moves.filter((move) => move.captured.length === most).map((move) => move.path[0]);
  const landed = chosen.path[chosen.path.length - 1];
  return [...new Set(from)].map((square) => (square === chosen.path[0] ? landed : square));
}

/**
 * Pure and deterministic (`now` only dates draw offers): validates `command`
 * against `state` and returns the next state plus the events to publish. Never
 * mutates its input.
 */
export function executeDamaCommand(
  state: DamaMatchRuntimeState,
  command: DamaRuntimeCommand,
  now: number = Date.now(),
): DamaRuntimeResult {
  if (!command.commandId.trim()) throw new Error('COMMAND_ID_REQUIRED');
  const { game } = state;
  if (game.phase !== DamaPhase.PLAYING) throw new Error('MATCH_NOT_PLAYING');
  // Draw offers and answers don't change the turn: whoever saw the board as it
  // stands may act on it.
  const oldest = game.boardVersion ?? game.version;
  if (command.expectedVersion < oldest || command.expectedVersion > game.version)
    throw new Error('MATCH_VERSION_CONFLICT');
  colorOfPlayer(game, command.playerId); // membership

  switch (command.type) {
    case 'MOVE':
      return move(state, command);
    case 'CLAIM':
      return claim(state, command);
    case 'DRAW_OFFER':
      return offerDraw(state, command, now);
    case 'DRAW_ACCEPT':
    case 'DRAW_DECLINE':
      return answerDraw(state, command, now);
    case 'RESIGN':
      return resign(state, command);
    default: {
      const exhaustive: never = command;
      throw new Error(`Unsupported command: ${String(exhaustive)}`);
    }
  }
}

function move(state: DamaMatchRuntimeState, command: DamaMoveCommand): DamaRuntimeResult {
  const { game } = state;
  if (game.currentPlayerId !== command.playerId) throw new Error('NOT_PLAYER_TURN');
  const color = colorOfPlayer(game, command.playerId);
  const moves = legalMoves(game.board, color, game.rulesVersion);
  const chosen = moves.find((candidate) => sameMove(candidate, command));
  if (!chosen) throw new Error('ILLEGAL_DAMA_MOVE');

  const movedMan = !isKing(game.board[chosen.path[0]]);
  const { board, promoted } = applyMove(game.board, chosen);
  const version = game.version + 1;
  const progress = chosen.captured.length > 0 || movedMan;
  const opponent = game.players.find((player) => player.color === opponentOf(color))!;

  let next: DamaGameState = {
    ...game,
    version,
    board,
    plyCount: game.plyCount + 1,
    pliesSinceProgress: progress ? 0 : game.pliesSinceProgress + 1,
    ...drawFields(game, board, version),
    // My own quiet move leaves my offer open; any other move answers it with no.
    ...(game.drawOffer && (progress || game.drawOffer.by !== command.playerId)
      ? { drawOffer: null }
      : {}),
    lastMove: chosen,
    ...(missedCaptureIsClaimable(game.rulesVersion) ? { claimOpen: true } : {}),
    currentPlayerId: opponent.userId,
  };
  const events: DamaRuntimeEvent[] = [
    {
      type: DamaRuntimeEventType.PIECE_MOVED,
      matchId: game.matchId,
      version,
      playerId: command.playerId,
      move: chosen,
      promoted,
      ...(next.drawLimit === undefined ? {} : { drawLimit: next.drawLimit }),
    },
  ];

  const replies = legalMoves(board, opponent.color, game.rulesVersion);
  if (countPieces(board, opponent.color) === 0) {
    next = finish(next, command.playerId, 'NO_PIECES');
  } else if (replies.length === 0) {
    next = finish(next, command.playerId, 'NO_MOVES'); // blocked = loss
  } else if (isDrawn(next, replies)) {
    next = finish(next, null, 'DRAW_RULE');
  } else {
    events.push({
      type: DamaRuntimeEventType.TURN_STARTED,
      matchId: game.matchId,
      version,
      playerId: opponent.userId,
      legalMoves: replies,
    });
  }
  if (next.phase === DamaPhase.FINISHED) events.push(finishedEvent(next));

  assertValidDamaState(next);
  const after: DamaMatchRuntimeState = missedCaptureIsClaimable(game.rulesVersion)
    ? { game: next, secret: { missed: missedBy(chosen, moves) } }
    : { game: next };
  return { commandId: command.commandId, state: after, events };
}

/**
 * "That piece missed a capture": the player to move says it about one enemy
 * piece, once, before their own move. Right: the piece comes off and they still
 * move. Wrong: nothing happens, and there is no second try this turn. The turn
 * clock keeps running either way (`keepsClock`).
 */
function claim(state: DamaMatchRuntimeState, command: DamaClaimCommand): DamaRuntimeResult {
  const { game } = state;
  if (game.currentPlayerId !== command.playerId) throw new Error('NOT_PLAYER_TURN');
  if (!game.claimOpen) throw new Error('DAMA_CLAIM_CLOSED');
  const color = colorOfPlayer(game, command.playerId);
  const opponent = game.players.find((player) => player.color === opponentOf(color))!;
  if (colorOf(game.board[command.square] ?? EMPTY) !== opponent.color)
    throw new Error('DAMA_CLAIM_NOT_A_PIECE');

  const version = game.version + 1;
  const about = {
    matchId: game.matchId,
    version,
    playerId: command.playerId,
    square: command.square,
  };
  const closed: DamaMatchRuntimeState['secret'] = { missed: [] };
  if (!state.secret?.missed.includes(command.square)) {
    const next: DamaGameState = {
      ...game,
      version,
      claimOpen: false,
      ...(game.boardVersion === undefined ? {} : { boardVersion: version }),
    };
    assertValidDamaState(next);
    return {
      commandId: command.commandId,
      state: { game: next, secret: closed },
      events: [{ type: DamaRuntimeEventType.CLAIM_FAILED, ...about }],
    };
  }

  const board = game.board.slice(0, command.square) + EMPTY + game.board.slice(command.square + 1);
  const mine = legalMoves(board, color, game.rulesVersion);
  let next: DamaGameState = {
    ...game,
    version,
    board,
    claimOpen: false,
    pliesSinceProgress: 0,
    ...drawFields(game, board, version),
    ...(game.drawOffer ? { drawOffer: null } : {}),
  };
  const events: DamaRuntimeEvent[] = [
    {
      type: DamaRuntimeEventType.PIECE_CLAIMED,
      ...about,
      legalMoves: mine,
      ...(next.drawLimit === undefined ? {} : { drawLimit: next.drawLimit }),
    },
  ];
  if (countPieces(board, opponent.color) === 0) {
    next = finish(next, command.playerId, 'NO_PIECES');
  } else if (isDrawn(next, mine)) {
    next = finish(next, null, 'DRAW_RULE');
  } else if (mine.length === 0) {
    // Their only move was to take that very piece: the claim was their move.
    next = { ...next, currentPlayerId: opponent.userId };
    const replies = legalMoves(board, opponent.color, game.rulesVersion);
    if (replies.length === 0) {
      next = finish(next, command.playerId, 'NO_MOVES');
    } else {
      events.push({
        type: DamaRuntimeEventType.TURN_STARTED,
        matchId: game.matchId,
        version,
        playerId: opponent.userId,
        legalMoves: replies,
      });
    }
  }
  if (next.phase === DamaPhase.FINISHED) events.push(finishedEvent(next));
  assertValidDamaState(next);
  return { commandId: command.commandId, state: { game: next, secret: closed }, events };
}

/** What a changed board means for the draw rules (nothing in older matches). */
function drawFields(game: DamaGameState, board: string, version: number): Partial<DamaGameState> {
  return {
    ...(game.drawLimit === undefined ? {} : { drawLimit: damaDrawLimit(board, game.drawRules) }),
    ...(game.boardVersion === undefined ? {} : { boardVersion: version }),
  };
}

/** The opponent's offer, if it can still be answered. */
function offerTo(game: DamaGameState, playerId: string, now: number) {
  const offer = game.drawOffer;
  if (!offer || offer.by === playerId) return null;
  return now <= offer.expiresAtMs + DRAW_OFFER_GRACE_MS ? offer : null;
}

/**
 * Offer a draw: near the draw limit or in a small ending only, a few times a game and not right
 * after the last one, so it can't be used to disturb. If the opponent's own
 * offer is open, both want it: that is a draw.
 */
function offerDraw(
  state: DamaMatchRuntimeState,
  command: DamaDrawCommand,
  now: number,
): DamaRuntimeResult {
  const { game } = state;
  const { playerId } = command;
  if (game.drawRules !== DRAW_RULES_AGREED || game.drawLimit === undefined)
    throw new Error('DAMA_DRAW_NOT_AVAILABLE');
  if (offerTo(game, playerId, now)) return agreeDraw(state, command);
  if (!damaDrawCanBeOffered(game.board, game.drawLimit - game.pliesSinceProgress))
    throw new Error('DAMA_DRAW_NOT_AVAILABLE');
  const made = game.drawOffers?.[playerId];
  if (
    made &&
    (made.count >= DRAW_OFFERS_MAX || game.plyCount - made.ply < DRAW_OFFER_GAP_MOVES * 2)
  )
    throw new Error('DAMA_DRAW_TOO_MANY');

  const version = game.version + 1;
  const expiresAtMs = now + DRAW_OFFER_MS;
  const next: DamaGameState = {
    ...game,
    version,
    drawOffer: { by: playerId, version, expiresAtMs },
    drawOffers: {
      ...game.drawOffers,
      [playerId]: { count: (made?.count ?? 0) + 1, ply: game.plyCount },
    },
  };
  assertValidDamaState(next);
  return {
    commandId: command.commandId,
    state: { ...state, game: next },
    events: [
      {
        type: DamaRuntimeEventType.DRAW_OFFERED,
        matchId: game.matchId,
        version,
        playerId,
        expiresAtMs,
      },
    ],
  };
}

/** Answer the opponent's open offer, which the answer must have seen. */
function answerDraw(
  state: DamaMatchRuntimeState,
  command: DamaDrawCommand,
  now: number,
): DamaRuntimeResult {
  const { game } = state;
  const offer = offerTo(game, command.playerId, now);
  if (!offer || command.expectedVersion < offer.version) throw new Error('DAMA_DRAW_OFFER_GONE');
  if (command.type === 'DRAW_ACCEPT') return agreeDraw(state, command);
  const version = game.version + 1;
  const next: DamaGameState = { ...game, version, drawOffer: null };
  assertValidDamaState(next);
  return {
    commandId: command.commandId,
    state: { ...state, game: next },
    events: [
      {
        type: DamaRuntimeEventType.DRAW_DECLINED,
        matchId: game.matchId,
        version,
        playerId: command.playerId,
      },
    ],
  };
}

function agreeDraw(state: DamaMatchRuntimeState, command: DamaDrawCommand): DamaRuntimeResult {
  const { game } = state;
  const version = game.version + 1;
  const next = finish({ ...game, version }, null, 'DRAW_AGREED');
  assertValidDamaState(next);
  return {
    commandId: command.commandId,
    state: { game: next },
    events: [
      {
        type: DamaRuntimeEventType.DRAW_ACCEPTED,
        matchId: game.matchId,
        version,
        playerId: command.playerId,
      },
      finishedEvent(next),
    ],
  };
}

function resign(state: DamaMatchRuntimeState, command: DamaResignCommand): DamaRuntimeResult {
  const { game } = state;
  const winner = game.players.find((player) => player.userId !== command.playerId)!;
  const version = game.version + 1;
  const next = finish({ ...game, version }, winner.userId, 'RESIGN');
  assertValidDamaState(next);
  return {
    commandId: command.commandId,
    state: { game: next },
    events: [
      {
        type: DamaRuntimeEventType.PLAYER_RESIGNED,
        matchId: game.matchId,
        version,
        playerId: command.playerId,
      },
      finishedEvent(next),
    ],
  };
}

/**
 * The draw rule. New matches: their board's limit, and never while the side
 * to move has a capture (it might win). Older matches: 40 plies.
 * Under free capture that player gets this one chance: declining it (the count
 * goes past the limit) is a draw, else unused captures would keep a game alive.
 */
function isDrawn(game: DamaGameState, replies: DamaMove[]): boolean {
  if (game.drawLimit === undefined) return game.pliesSinceProgress >= DAMA_DRAW_PLIES;
  if (game.pliesSinceProgress < game.drawLimit) return false;
  if (captureIsFree(game.rulesVersion) && game.pliesSinceProgress > game.drawLimit) return true;
  return !replies.some((reply) => reply.captured.length > 0);
}

/** `winnerId` null means a draw. */
function finish(
  game: DamaGameState,
  winnerId: string | null,
  reason: DamaFinishReason,
): DamaGameState {
  const loserId = game.players.find((player) => player.userId !== winnerId)!.userId;
  return {
    ...game,
    phase: DamaPhase.FINISHED,
    currentPlayerId: null,
    ...(game.drawOffer ? { drawOffer: null } : {}),
    winnerOrder: winnerId ? [winnerId, loserId] : [],
    result: winnerId ? 'WIN' : 'DRAW',
    finishReason: reason,
  };
}

function finishedEvent(game: DamaGameState): DamaRuntimeEvent {
  return {
    type: DamaRuntimeEventType.MATCH_FINISHED,
    matchId: game.matchId,
    version: game.version,
    winnerOrder: [...game.winnerOrder],
    result: game.result!,
    reason: game.finishReason!,
  };
}
