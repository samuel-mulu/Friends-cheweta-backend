import { DiceProvider } from '../dice';
import {
  LUDO_CLASSIC_V3,
  LudoGameState,
  LudoRulesVersion,
  rulesFor,
  LudoMatchPhase,
  LudoTokenState,
  LudoTurnPhase,
  assertValidLudoState,
  createInitialLudoState,
  LudoMatchOptions,
  LUDO_BASE_PROGRESS,
  tokensToWinOf,
  isAllInYard,
  ENTRY_MAX_MISSES,
  ENTRY_SIX_TICKETS,
  SIX_MAX_MISSES,
  SIX_TICKETS,
  LudoBonusReason,
} from '../domain';
import { LudoEngine, skipsCapture } from '../engine';
import {
  LudoMatchRuntimeState,
  LudoRuntimeCommand,
  LudoRuntimeEvent,
  LudoRuntimeEventType,
  LudoRuntimeResult,
  MoveTokenCommand,
  ResignCommand,
  RollDiceCommand,
  RollForStartCommand,
} from './ludo.runtime.types';

function cloneGameState(state: LudoGameState): LudoGameState {
  return {
    ...state,
    players: state.players.map((player) => ({
      ...player,
      tokens: player.tokens.map((token) => ({ ...token })),
    })),
    legalTokenIds: [...state.legalTokenIds],
    winnerOrder: [...state.winnerOrder],
    ...(state.entryMisses ? { entryMisses: { ...state.entryMisses } } : {}),
    ...(state.sixHelp
      ? {
          sixHelp: {
            ...state.sixHelp,
            misses: { ...state.sixHelp.misses },
            out: [...state.sixHelp.out],
          },
        }
      : {}),
  };
}

function cloneRuntimeState(state: LudoMatchRuntimeState): LudoMatchRuntimeState {
  return {
    game: cloneGameState(state.game),
    startingRoll: {
      round: state.startingRoll.round,
      candidatePlayerIds: [...state.startingRoll.candidatePlayerIds],
      rolls: { ...state.startingRoll.rolls },
    },
    resignedPlayerIds: [...state.resignedPlayerIds],
    ...(state.missedCapturePlayerIds
      ? { missedCapturePlayerIds: [...state.missedCapturePlayerIds] }
      : {}),
  };
}

function cloneResult(result: LudoRuntimeResult): LudoRuntimeResult {
  return {
    commandId: result.commandId,
    state: cloneRuntimeState(result.state),
    events: result.events.map((event) => ({
      ...event,
      tokenIds: event.tokenIds ? [...event.tokenIds] : undefined,
      winnerOrder: event.winnerOrder ? [...event.winnerOrder] : undefined,
      candidatePlayerIds: event.candidatePlayerIds ? [...event.candidatePlayerIds] : undefined,
      move: event.move
        ? {
            ...event.move,
            move: { ...event.move.move, capturedTokenIds: [...event.move.move.capturedTokenIds] },
            tokenBefore: { ...event.move.tokenBefore },
            tokenAfter: { ...event.move.tokenAfter },
            capturedTokenIds: [...event.move.capturedTokenIds],
          }
        : undefined,
    })),
  };
}

function ensureCommandId(commandId: string): void {
  if (!commandId.trim()) throw new Error('COMMAND_ID_REQUIRED');
}

/**
 * B9 authoritative in-process match runtime.
 *
 * This object deliberately owns all turn/lifecycle transitions for one match.
 * It has no Socket.IO, Redis, Prisma, or wall-clock dependency. B12/B14 can
 * wrap this runtime with distributed persistence, locks, timers, and recovery.
 */
export class LudoMatchRuntime {
  private state: LudoMatchRuntimeState;

  constructor(
    matchId: string,
    playerIds: string[],
    private readonly dice: DiceProvider,
    private readonly engine = new LudoEngine(),
    rulesVersion: LudoRulesVersion = LUDO_CLASSIC_V3.version,
    options: LudoMatchOptions = {},
  ) {
    const game = createInitialLudoState(matchId, playerIds, rulesVersion, options);
    this.state = {
      game,
      startingRoll: {
        round: 1,
        candidatePlayerIds: [...playerIds],
        rolls: {},
      },
      resignedPlayerIds: [],
    };
  }

  static restore(
    state: LudoMatchRuntimeState,
    dice: DiceProvider,
    engine = new LudoEngine(),
  ): LudoMatchRuntime {
    const runtime = new LudoMatchRuntime(
      state.game.matchId,
      state.game.players.map((player) => player.userId),
      dice,
      engine,
    );
    runtime.state = cloneRuntimeState(state);
    runtime.assertRuntimeState();
    return runtime;
  }

  /** Rules this match was created with (stored in its state). */
  private get rules() {
    return rulesFor(this.state.game.rulesVersion);
  }

  getState(): LudoMatchRuntimeState {
    return cloneRuntimeState(this.state);
  }

  execute(command: LudoRuntimeCommand): LudoRuntimeResult {
    // Command idempotency is enforced by the persistence layer (LudoRuntimeService).
    ensureCommandId(command.commandId);
    if (command.expectedVersion !== this.state.game.version) {
      throw new Error('MATCH_VERSION_CONFLICT');
    }

    let events: LudoRuntimeEvent[];
    switch (command.type) {
      case 'ROLL_FOR_START':
        events = this.rollForStart(command);
        break;
      case 'ROLL_DICE':
        events = this.rollDice(command);
        break;
      case 'MOVE_TOKEN':
        events = this.moveToken(command);
        break;
      case 'RESIGN':
        events = this.resign(command);
        break;
      default: {
        const exhaustive: never = command;
        throw new Error(`Unsupported command: ${String(exhaustive)}`);
      }
    }

    this.assertRuntimeState();
    return {
      commandId: command.commandId,
      state: this.getState(),
      events: cloneResult({ commandId: command.commandId, state: this.state, events }).events,
    };
  }

  private rollForStart(command: RollForStartCommand): LudoRuntimeEvent[] {
    const game = this.state.game;
    if (game.phase !== LudoMatchPhase.PRE_GAME || game.turnPhase !== LudoTurnPhase.START_ROLL) {
      throw new Error('STARTING_ROLL_CLOSED');
    }
    if (!this.state.startingRoll.candidatePlayerIds.includes(command.playerId)) {
      throw new Error('PLAYER_NOT_ELIGIBLE_FOR_STARTING_ROLL');
    }
    if (this.state.startingRoll.rolls[command.playerId] !== undefined) {
      throw new Error('STARTING_ROLL_ALREADY_TAKEN');
    }

    const value = this.dice.roll();
    this.state.startingRoll.rolls[command.playerId] = value;
    game.version += 1;

    const events: LudoRuntimeEvent[] = [
      this.event(LudoRuntimeEventType.STARTING_ROLL, {
        playerId: command.playerId,
        diceValue: value,
        round: this.state.startingRoll.round,
      }),
    ];

    this.settleStartingRoll(events);
    return events;
  }

  /**
   * Once every candidate has rolled: a tie starts another round among the
   * leaders, otherwise the highest roll starts the match.
   */
  private settleStartingRoll(events: LudoRuntimeEvent[]): void {
    const game = this.state.game;
    const candidates = this.state.startingRoll.candidatePlayerIds;
    if (Object.keys(this.state.startingRoll.rolls).length !== candidates.length) return;

    const highest = Math.max(...candidates.map((id) => this.state.startingRoll.rolls[id]));
    const leaders = candidates.filter((id) => this.state.startingRoll.rolls[id] === highest);

    if (leaders.length > 1) {
      this.state.startingRoll = {
        round: this.state.startingRoll.round + 1,
        candidatePlayerIds: leaders,
        rolls: {},
      };
      events.push(
        this.event(LudoRuntimeEventType.STARTING_ROLL_TIE, {
          round: this.state.startingRoll.round,
          candidatePlayerIds: [...leaders],
        }),
      );
      return;
    }

    const starter = leaders[0];
    game.phase = LudoMatchPhase.PLAYING;
    game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
    game.currentPlayerId = starter;
    game.diceValue = null;
    game.legalTokenIds = [];
    game.consecutiveSixes = 0;

    events.push(
      this.event(LudoRuntimeEventType.MATCH_STARTED, { playerId: starter }),
      this.event(LudoRuntimeEventType.TURN_STARTED, { playerId: starter }),
    );
  }

  private rollDice(command: RollDiceCommand): LudoRuntimeEvent[] {
    const game = this.state.game;
    this.assertPlayingTurn(command.playerId, LudoTurnPhase.WAITING_FOR_ROLL);

    // A six is likelier after turns without one (older matches: only until
    // their first token is out).
    const help = game.sixHelp;
    const misses = help ? undefined : this.entryMissesOf(command.playerId);
    const sixTickets = help
      ? this.openingSixTickets()
      : misses === undefined
        ? undefined
        : ENTRY_SIX_TICKETS[misses];
    const value = sixTickets === undefined ? this.dice.roll() : this.dice.rollEntry(sixTickets);
    if (game.entryMisses && misses !== undefined && value !== 6) {
      game.entryMisses[command.playerId] = Math.min(misses + 1, ENTRY_MAX_MISSES);
    }
    if (help) {
      if (value === 6) help.misses[command.playerId] = 0;
      else if (!help.bonus) {
        help.misses[command.playerId] = Math.min(help.misses[command.playerId] + 1, SIX_MAX_MISSES);
      }
      help.bonus = false;
    }
    game.version += 1;
    game.diceValue = value;
    game.legalTokenIds = [];

    const events: LudoRuntimeEvent[] = [
      this.event(LudoRuntimeEventType.DICE_ROLLED, {
        playerId: command.playerId,
        diceValue: value,
        ...(sixTickets === undefined ? {} : { sixTickets }),
      }),
    ];

    if (value === 6) {
      const nextSixCount = game.consecutiveSixes + 1;
      if (nextSixCount >= this.rules.maxConsecutiveSixes) {
        game.consecutiveSixes = 0;
        events.push(
          this.event(LudoRuntimeEventType.THIRD_SIX_FORFEITED, {
            playerId: command.playerId,
            diceValue: value,
          }),
        );
        this.advanceTurn(events);
        return events;
      }
      game.consecutiveSixes = nextSixCount;
    } else {
      game.consecutiveSixes = 0;
    }

    const legalTokenIds = this.engine.getLegalTokenIds(game, command.playerId, value);
    game.legalTokenIds = [...legalTokenIds];

    // DRAIN ONLY, remove once no pre-cleanup match is live: a match created
    // before December 2026 may carry `yardTries: 3` and keeps its "three tries
    // while all tokens are in the yard" until it ends. New matches have no
    // yardTries, so a miss always falls through to the pass below.
    const tries = game.yardTries ?? 1;
    if (
      tries > 1 &&
      legalTokenIds.length === 0 &&
      value !== 6 &&
      this.allInYard(command.playerId)
    ) {
      const missed = (game.yardMisses ?? 0) + 1;
      if (missed < tries) {
        game.yardMisses = missed;
        game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
        game.diceValue = null;
        events.push(
          this.event(LudoRuntimeEventType.EXTRA_ROLL_GRANTED, {
            playerId: command.playerId,
            reason: 'YARD_TRY',
            tryNumber: missed + 1,
            tries,
          }),
        );
        return events;
      }
    }
    if (legalTokenIds.length > 0 && game.yardMisses) game.yardMisses = 0;

    if (legalTokenIds.length === 0) {
      events.push(
        this.event(LudoRuntimeEventType.NO_LEGAL_MOVE, {
          playerId: command.playerId,
          diceValue: value,
        }),
      );

      const reasons = this.bonusReasons(value, false, false);
      if (reasons.length > 0) {
        if (help) help.bonus = true;
        game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
        game.diceValue = null;
        events.push(
          this.event(LudoRuntimeEventType.EXTRA_ROLL_GRANTED, {
            playerId: command.playerId,
            reasons,
          }),
        );
      } else {
        this.advanceTurn(events);
      }
      return events;
    }

    game.turnPhase = LudoTurnPhase.WAITING_FOR_MOVE;

    // Only one possible move, or tokens that all stand on the same square (or
    // in the yard), where every choice gives the same board: play it now instead
    // of making the player tap. Same command, so it is atomic and versions stay
    // ordered.
    if (this.rules.autoMoveSingleLegal && this.sameChoice(command.playerId, legalTokenIds)) {
      return [
        ...events,
        ...this.moveToken({
          type: 'MOVE_TOKEN',
          commandId: command.commandId,
          playerId: command.playerId,
          expectedVersion: game.version,
          tokenId: legalTokenIds[0],
        }),
      ];
    }

    events.push(
      this.event(LudoRuntimeEventType.LEGAL_MOVES_READY, {
        playerId: command.playerId,
        tokenIds: [...legalTokenIds],
        legalMoves: this.engine.previewMoves(game, command.playerId, value),
      }),
    );
    return events;
  }

  /** Whether every one of [tokenIds] stands at the same place, so choosing means nothing. */
  private sameChoice(playerId: string, tokenIds: string[]): boolean {
    const tokens = this.state.game.players.find((player) => player.userId === playerId)?.tokens;
    const places = new Set(
      tokens?.filter((token) => tokenIds.includes(token.id)).map((token) => token.progress),
    );
    return places.size === 1;
  }

  private moveToken(command: MoveTokenCommand): LudoRuntimeEvent[] {
    const game = this.state.game;
    this.assertPlayingTurn(command.playerId, LudoTurnPhase.WAITING_FOR_MOVE);
    if (game.diceValue === null) throw new Error('DICE_NOT_ROLLED');
    if (!game.legalTokenIds.includes(command.tokenId)) throw new Error('ILLEGAL_LUDO_MOVE');

    const diceValue = game.diceValue;
    // "Forget to send back and you lose": choosing another token while a
    // capture was possible ends this player's game (the move is not played),
    // unless it brings that token home.
    if (
      this.rules.missedCaptureLoses &&
      skipsCapture(
        game,
        this.engine.getLegalMoves(game, command.playerId, diceValue),
        command.tokenId,
      )
    ) {
      return this.forfeitForMissedCapture(command);
    }
    const beforeFinished = this.playerFinished(command.playerId);
    const result = this.engine.move(game, command.playerId, command.tokenId, diceValue);
    this.state.game = result.state;
    const next = this.state.game;
    next.diceValue = null;
    next.legalTokenIds = [];

    const events: LudoRuntimeEvent[] = [
      this.event(LudoRuntimeEventType.TOKEN_MOVED, {
        playerId: command.playerId,
        tokenId: command.tokenId,
        move: result.resolution,
      }),
    ];

    if (result.resolution.capturedTokenIds.length > 0) {
      events.push(
        this.event(LudoRuntimeEventType.TOKEN_CAPTURED, {
          playerId: command.playerId,
          tokenId: command.tokenId,
          tokenIds: [...result.resolution.capturedTokenIds],
        }),
      );
    }

    if (result.resolution.tokenAfter.state === LudoTokenState.FINISHED) {
      events.push(
        this.event(LudoRuntimeEventType.TOKEN_FINISHED, {
          playerId: command.playerId,
          tokenId: command.tokenId,
        }),
      );
    }

    const nowFinished = this.playerFinished(command.playerId);
    if (!beforeFinished && nowFinished && !next.winnerOrder.includes(command.playerId)) {
      next.winnerOrder.push(command.playerId);
      events.push(
        this.event(LudoRuntimeEventType.PLAYER_FINISHED, {
          playerId: command.playerId,
          tokenIds: this.retireTokens(command.playerId),
        }),
      );
    }

    if (this.tryFinishMatch(events)) return events;

    // One extra roll at most, however many reasons apply.
    const reasons = this.bonusReasons(
      diceValue,
      result.resolution.capturedTokenIds.length > 0,
      result.resolution.tokenAfter.state === LudoTokenState.FINISHED,
    );
    const earnedExtraRoll = reasons.length > 0;
    const mayRollAgain =
      earnedExtraRoll && !nowFinished && !this.state.resignedPlayerIds.includes(command.playerId);

    if (mayRollAgain) {
      next.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
      if (next.sixHelp) next.sixHelp.bonus = true;
      events.push(
        this.event(LudoRuntimeEventType.EXTRA_ROLL_GRANTED, {
          playerId: command.playerId,
          reasons,
        }),
      );
      return events;
    }

    this.advanceTurn(events);
    return events;
  }

  /** Allowed while playing and during the starting roll (who goes first). */
  private resign(command: ResignCommand): LudoRuntimeEvent[] {
    const game = this.state.game;
    if (game.phase === LudoMatchPhase.FINISHED) throw new Error('MATCH_NOT_PLAYING');
    if (!game.players.some((player) => player.userId === command.playerId))
      throw new Error('PLAYER_NOT_IN_MATCH');
    if (this.state.resignedPlayerIds.includes(command.playerId))
      throw new Error('PLAYER_ALREADY_RESIGNED');
    if (game.winnerOrder.includes(command.playerId))
      throw new Error('FINISHED_PLAYER_CANNOT_RESIGN');

    game.version += 1;
    this.state.resignedPlayerIds.push(command.playerId);
    const events: LudoRuntimeEvent[] = [
      this.event(LudoRuntimeEventType.PLAYER_RESIGNED, {
        playerId: command.playerId,
        tokenIds: this.retireTokens(command.playerId),
      }),
    ];

    if (this.tryFinishMatch(events)) return events;

    if (game.phase === LudoMatchPhase.PRE_GAME) {
      // Still choosing who starts: the others roll on without them.
      const startingRoll = this.state.startingRoll;
      startingRoll.candidatePlayerIds = startingRoll.candidatePlayerIds.filter(
        (id) => id !== command.playerId,
      );
      delete startingRoll.rolls[command.playerId];
      this.settleStartingRoll(events);
      return events;
    }

    if (game.currentPlayerId === command.playerId) this.advanceTurn(events);
    else this.refreshLegalMoves(events[0]);
    return events;
  }

  /**
   * Someone left while another player is choosing a token: their tokens are
   * off the board (in an older match a blockade may be gone), so the choices are worked out
   * again and sent with the resignation. Not a new LEGAL_MOVES_READY: the
   * player's clock keeps running.
   */
  private refreshLegalMoves(resigned: LudoRuntimeEvent): void {
    const game = this.state.game;
    if (game.turnPhase !== LudoTurnPhase.WAITING_FOR_MOVE) return;
    if (game.currentPlayerId === null || game.diceValue === null) return;
    game.legalTokenIds = this.engine.getLegalTokenIds(game, game.currentPlayerId, game.diceValue);
    resigned.legalMoves = this.engine.previewMoves(game, game.currentPlayerId, game.diceValue);
  }

  /**
   * Out like a resignation (ranked behind the players still in), with its own
   * event so everyone sees why. With two players the opponent wins.
   */
  private forfeitForMissedCapture(command: MoveTokenCommand): LudoRuntimeEvent[] {
    const game = this.state.game;
    game.version += 1;
    game.diceValue = null;
    game.legalTokenIds = [];
    this.state.resignedPlayerIds.push(command.playerId);
    this.state.missedCapturePlayerIds = [
      ...(this.state.missedCapturePlayerIds ?? []),
      command.playerId,
    ];
    const events: LudoRuntimeEvent[] = [
      this.event(LudoRuntimeEventType.CAPTURE_MISSED, {
        playerId: command.playerId,
        tokenId: command.tokenId,
        tokenIds: this.retireTokens(command.playerId),
      }),
    ];
    if (this.tryFinishMatch(events)) return events;
    this.advanceTurn(events);
    return events;
  }

  private assertPlayingTurn(playerId: string, requiredPhase: LudoTurnPhase): void {
    const game = this.state.game;
    if (game.phase !== LudoMatchPhase.PLAYING) throw new Error('MATCH_NOT_PLAYING');
    if (game.currentPlayerId !== playerId) throw new Error('NOT_PLAYER_TURN');
    if (game.turnPhase !== requiredPhase) throw new Error('INVALID_TURN_PHASE');
    if (this.state.resignedPlayerIds.includes(playerId)) throw new Error('PLAYER_RESIGNED');
    if (game.winnerOrder.includes(playerId)) throw new Error('PLAYER_ALREADY_FINISHED');
  }

  private activePlayerIds(): string[] {
    const excluded = new Set([...this.state.game.winnerOrder, ...this.state.resignedPlayerIds]);
    return this.state.game.players.map((player) => player.userId).filter((id) => !excluded.has(id));
  }

  /** Why a roll or move earns another roll (empty: it does not). */
  private bonusReasons(diceValue: number, captured: boolean, finished: boolean): LudoBonusReason[] {
    const rules = this.rules;
    const reasons: LudoBonusReason[] = [];
    if (diceValue === 6 && rules.sixGrantsExtraRoll) reasons.push('SIX');
    if (captured && rules.captureGrantsExtraRoll) reasons.push('CAPTURE');
    if (finished && rules.finishGrantsExtraRoll) reasons.push('HOME');
    return reasons;
  }

  /** The six tickets of the next roll; undefined = a fair die (an extra roll). */
  private openingSixTickets(): number | undefined {
    const help = this.state.game.sixHelp!;
    if (help.bonus) return undefined;
    return SIX_TICKETS;
  }

  /**
   * Older matches only (no `sixHelp`).
   * The missed turns that set the odds of [playerId]'s next roll; undefined =
   * a fair die. Only the roll that opens the turn of a player with no token out
   * yet counts: such a player's only possible bonus roll follows a six blocked
   * at the start square, hence the six count. A player with a token on the
   * board (or home) loses the help for good, even if it is captured later.
   */
  private entryMissesOf(playerId: string): number | undefined {
    const game = this.state.game;
    const misses = game.entryMisses?.[playerId];
    if (misses === undefined) return undefined;
    const player = game.players.find((p) => p.userId === playerId);
    if (!player || player.tokens.some((token) => token.state !== LudoTokenState.BASE)) {
      delete game.entryMisses![playerId];
      return undefined;
    }
    return game.consecutiveSixes === 0 ? misses : undefined;
  }

  /** No token of [playerId] is on the board: all in the yard (or finished). */
  private allInYard(playerId: string): boolean {
    const player = this.state.game.players.find((p) => p.userId === playerId);
    if (!player) return false;
    return isAllInYard(player);
  }

  private advanceTurn(events: LudoRuntimeEvent[]): void {
    const game = this.state.game;
    if (game.yardMisses) game.yardMisses = 0;
    const active = this.activePlayerIds();
    if (active.length === 0) {
      this.tryFinishMatch(events);
      return;
    }

    const playerOrder = game.players.map((player) => player.userId);
    const currentIndex =
      game.currentPlayerId === null ? -1 : playerOrder.indexOf(game.currentPlayerId);
    let nextPlayerId: string | null = null;
    for (let step = 1; step <= playerOrder.length; step += 1) {
      const candidate =
        playerOrder[(currentIndex + step + playerOrder.length) % playerOrder.length];
      if (active.includes(candidate)) {
        nextPlayerId = candidate;
        break;
      }
    }
    if (!nextPlayerId) throw new Error('NO_ACTIVE_PLAYER');

    game.currentPlayerId = nextPlayerId;
    if (game.sixHelp) game.sixHelp.bonus = false;
    game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
    game.diceValue = null;
    game.legalTokenIds = [];
    game.consecutiveSixes = 0;
    events.push(this.event(LudoRuntimeEventType.TURN_STARTED, { playerId: nextPlayerId }));
  }

  private tryFinishMatch(events: LudoRuntimeEvent[]): boolean {
    const game = this.state.game;
    const active = this.activePlayerIds();
    // 3–4 players: the winner takes the pot, so the match ends at the first
    // winner (nobody plays on for places that pay nothing). 1v1 is unchanged.
    const firstWinnerEnds = game.players.length > 2 && game.winnerOrder.length > 0;
    if (active.length > 1 && !firstWinnerEnds) return false;

    for (const playerId of this.byProgress(active)) {
      if (!game.winnerOrder.includes(playerId)) game.winnerOrder.push(playerId);
    }

    // Resigned players rank behind players that remained active. Reverse resign
    // order means the earliest resignation is last.
    const resignedRanking = [...this.state.resignedPlayerIds].reverse();
    for (const playerId of resignedRanking) {
      if (!game.winnerOrder.includes(playerId)) game.winnerOrder.push(playerId);
    }

    // Defensive fallback for malformed/recovered states: every participant must
    // appear exactly once in the final ranking.
    for (const player of game.players) {
      if (!game.winnerOrder.includes(player.userId)) game.winnerOrder.push(player.userId);
    }

    game.phase = LudoMatchPhase.FINISHED;
    game.turnPhase = LudoTurnPhase.COMPLETE;
    game.currentPlayerId = null;
    game.diceValue = null;
    game.legalTokenIds = [];
    game.consecutiveSixes = 0;
    events.push(
      this.event(LudoRuntimeEventType.MATCH_FINISHED, {
        winnerOrder: [...game.winnerOrder],
      }),
    );
    return true;
  }

  /**
   * A player who is out (goal reached or resigned) takes their shared-track
   * tokens off the board, back to the yard: a token that never moves again
   * must not block or be captured by the players still racing. Tokens already
   * in the private home column stay where they are (they cannot interact with
   * anyone, and pulling them out of the lane looks like a bug). Returns the
   * retired ids (sent as the event's `tokenIds` so clients mirror it).
   */
  private retireTokens(playerId: string): string[] {
    const player = this.state.game.players.find((item) => item.userId === playerId);
    if (!player) throw new Error('PLAYER_NOT_IN_MATCH');
    const retired: string[] = [];
    for (const token of player.tokens) {
      if (token.state !== LudoTokenState.ACTIVE) continue;
      token.state = LudoTokenState.BASE;
      token.progress = LUDO_BASE_PROGRESS;
      retired.push(token.id);
    }
    return retired;
  }

  /**
   * Players still racing, best first: more tokens home, then more distance
   * covered, then seat order.
   */
  private byProgress(playerIds: string[]): string[] {
    const seat = (id: string) => this.state.game.players.findIndex((p) => p.userId === id);
    const score = (id: string) => {
      const tokens = this.state.game.players[seat(id)].tokens;
      return {
        home: tokens.filter((token) => token.state === LudoTokenState.FINISHED).length,
        distance: tokens.reduce((sum, token) => sum + Math.max(0, token.progress), 0),
      };
    };
    return [...playerIds].sort((a, b) => {
      const sa = score(a);
      const sb = score(b);
      return sb.home - sa.home || sb.distance - sa.distance || seat(a) - seat(b);
    });
  }

  /** Finished = this match's goal reached ("first to N home"; default all four). */
  private playerFinished(playerId: string): boolean {
    const player = this.state.game.players.find((item) => item.userId === playerId);
    if (!player) throw new Error('PLAYER_NOT_IN_MATCH');
    const home = player.tokens.filter((token) => token.state === LudoTokenState.FINISHED).length;
    return home >= tokensToWinOf(this.state.game);
  }

  private event(
    type: LudoRuntimeEventType,
    data: Omit<LudoRuntimeEvent, 'type' | 'matchId' | 'version'> = {},
  ): LudoRuntimeEvent {
    return {
      type,
      matchId: this.state.game.matchId,
      version: this.state.game.version,
      ...data,
    };
  }

  private assertRuntimeState(): void {
    assertValidLudoState(this.state.game);
    const playerIds = this.state.game.players.map((player) => player.userId);
    const playerSet = new Set(playerIds);
    for (const id of this.state.startingRoll.candidatePlayerIds) {
      if (!playerSet.has(id)) throw new Error('Invalid starting-roll candidate.');
    }
    for (const id of Object.keys(this.state.startingRoll.rolls)) {
      if (!this.state.startingRoll.candidatePlayerIds.includes(id)) {
        throw new Error('Starting roll exists for a non-candidate.');
      }
    }
    for (const id of this.state.resignedPlayerIds) {
      if (!playerSet.has(id)) throw new Error('Invalid resigned player.');
    }
    if (new Set(this.state.resignedPlayerIds).size !== this.state.resignedPlayerIds.length) {
      throw new Error('Duplicate resigned player.');
    }
    for (const id of this.state.missedCapturePlayerIds ?? []) {
      if (!this.state.resignedPlayerIds.includes(id))
        throw new Error('Missed capture without forfeit.');
    }
    if (new Set(this.state.game.winnerOrder).size !== this.state.game.winnerOrder.length) {
      throw new Error('Duplicate winner ranking.');
    }
  }
}
