import { FixedDiceProvider } from '../dice';
import { chooseTimeoutMove } from '../../../realtime/timeout/timeout-move-chooser';
import {
  LudoMatchPhase,
  LudoRulesVersion,
  LudoTokenState,
  LudoTurnPhase,
  assertValidLudoState,
  boardFor,
  createInitialLudoState,
  rulesFor,
} from '../domain';
import { LudoEngine } from '../engine';
import { LudoMatchRuntime } from './ludo.match-runtime';
import { LudoRuntimeEventType } from './ludo.runtime.types';

/**
 * The three Ludo types: መመለስ ያለበት (LUDO_CLASSIC_V3), መመለስ የሌለበት
 * (LUDO_NO_CAPTURE_V1) and መመለስ የረሳ ይሸነፋል (LUDO_MISSED_CAPTURE_V1).
 *
 * RED = p1 (start square 0); YELLOW = p2 (start square 26). RED at progress
 * 10 rolling 2 lands on global 12, where YELLOW at progress 38 stands (not safe).
 */
function position(version: LudoRulesVersion, red: number[], yellow: number[]) {
  const game = createInitialLudoState('m1', ['p1', 'p2'], version);
  const board = boardFor(version);
  game.phase = LudoMatchPhase.PLAYING;
  game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
  game.currentPlayerId = 'p1';
  const place = (playerIndex: number, progress: number[]) =>
    game.players[playerIndex].tokens.forEach((token, i) => {
      const p = progress[i] ?? -1;
      token.progress = p;
      token.state =
        p < 0
          ? LudoTokenState.BASE
          : p >= board.finish
            ? LudoTokenState.FINISHED
            : p >= board.homeStart
              ? LudoTokenState.HOME_PATH
              : LudoTokenState.ACTIVE;
    });
  place(0, red);
  place(1, yellow);
  return game;
}

function runtime(
  version: LudoRulesVersion,
  red: number[],
  yellow: number[],
  dice: number[],
  walls = false,
) {
  const game = position(version, red, yellow);
  if (walls) delete game.openStacks;
  return LudoMatchRuntime.restore(
    {
      game,
      startingRoll: { round: 1, candidatePlayerIds: ['p1', 'p2'], rolls: {} },
      resignedPlayerIds: [],
    },
    new FixedDiceProvider(dice),
  );
}

const roll = (r: LudoMatchRuntime) =>
  r.execute({
    type: 'ROLL_DICE',
    commandId: 'roll',
    playerId: 'p1',
    expectedVersion: r.getState().game.version,
  });
const move = (r: LudoMatchRuntime, tokenId: string) =>
  r.execute({
    type: 'MOVE_TOKEN',
    commandId: `move-${tokenId}`,
    playerId: 'p1',
    tokenId,
    expectedVersion: r.getState().game.version,
  });
const types = (events: Array<{ type: LudoRuntimeEventType }>) => events.map((e) => e.type);
const yellowToken = (r: LudoMatchRuntime) => r.getState().game.players[1].tokens[0];

describe('Ludo types (rules registry)', () => {
  it('only the capture rules differ from the classic V3', () => {
    const classic = rulesFor('LUDO_CLASSIC_V3');
    expect(rulesFor('LUDO_NO_CAPTURE_V1')).toEqual({
      ...classic,
      version: 'LUDO_NO_CAPTURE_V1',
      captureEnabled: false,
      captureGrantsExtraRoll: false,
    });
    expect(rulesFor('LUDO_MISSED_CAPTURE_V1')).toEqual({
      ...classic,
      version: 'LUDO_MISSED_CAPTURE_V1',
      missedCaptureLoses: true,
    });
    expect(classic).toMatchObject({ captureEnabled: true, missedCaptureLoses: false });
  });
});

describe('መመለስ ያለበት (classic V3): landing on a lone opponent sends it home', () => {
  it('captures', () => {
    const r = runtime('LUDO_CLASSIC_V3', [10, 20], [38], [2]);
    roll(r);
    expect(types(move(r, 'RED-1').events)).toContain(LudoRuntimeEventType.TOKEN_CAPTURED);
    expect(yellowToken(r).state).toBe(LudoTokenState.BASE);
  });

  it('older matches: opposing tokens may not share a non-safe square', () => {
    const game = position('LUDO_CLASSIC_V3', [12], [38]);
    delete game.openStacks;
    expect(() => assertValidLudoState(game)).toThrow(/cannot coexist/);
  });
});

describe('መመለስ የሌለበት (no captures)', () => {
  it('landing on an opponent shares the square; nobody goes home', () => {
    const r = runtime('LUDO_NO_CAPTURE_V1', [10, 20], [38], [2]);
    const rolled = roll(r);
    const ready = rolled.events.find((e) => e.type === LudoRuntimeEventType.LEGAL_MOVES_READY);
    expect(ready?.legalMoves?.every((m) => m.captures.length === 0)).toBe(true);

    const result = move(r, 'RED-1');
    expect(types(result.events)).not.toContain(LudoRuntimeEventType.TOKEN_CAPTURED);
    expect(r.getState().game.players[0].tokens[0].progress).toBe(12);
    expect(yellowToken(r)).toMatchObject({ progress: 38, state: LudoTokenState.ACTIVE });
    // Sharing earns no extra roll (nothing was captured): the turn passes.
    expect(r.getState().game.currentPlayerId).toBe('p2');
  });

  it('opposing tokens may share any square', () => {
    expect(() => assertValidLudoState(position('LUDO_NO_CAPTURE_V1', [12], [38]))).not.toThrow();
  });

  it('older matches: a blockade cannot form on top of an opponent', () => {
    // RED-2 already shares global 12 with YELLOW; RED-1 joining it would make a
    // blockade over the opponent, so only RED-2 can move (and is auto-played).
    const r = runtime('LUDO_NO_CAPTURE_V1', [10, 12], [38], [2], true);
    roll(r);
    const tokens = r.getState().game.players[0].tokens;
    expect(tokens[0].progress).toBe(10);
    expect(tokens[1].progress).toBe(14);
  });
});

describe('መመለስ የረሳ ይሸነፋል (forget to send back and you lose)', () => {
  it('moving another token while a capture is possible forfeits the match', () => {
    const r = runtime('LUDO_MISSED_CAPTURE_V1', [10, 20], [38], [2]);
    roll(r);
    const result = move(r, 'RED-2');
    expect(types(result.events)).toEqual([
      LudoRuntimeEventType.CAPTURE_MISSED,
      LudoRuntimeEventType.MATCH_FINISHED,
    ]);
    const missed = result.events[0];
    expect(missed).toMatchObject({ playerId: 'p1', tokenId: 'RED-2' });
    const state = r.getState();
    expect(state.game.phase).toBe(LudoMatchPhase.FINISHED);
    expect(state.game.winnerOrder).toEqual(['p2', 'p1']);
    expect(state.missedCapturePlayerIds).toEqual(['p1']);
    // The losing move is not played; like any player who is out, the
    // forfeiting player's board tokens go back to the yard.
    expect(types(result.events)).not.toContain(LudoRuntimeEventType.TOKEN_MOVED);
    expect(missed.tokenIds).toEqual(['RED-1', 'RED-2']);
    expect(yellowToken(r)).toMatchObject({ progress: 38, state: LudoTokenState.ACTIVE });
  });

  it('taking the capture plays on normally', () => {
    const r = runtime('LUDO_MISSED_CAPTURE_V1', [10, 20], [38], [2]);
    roll(r);
    expect(types(move(r, 'RED-1').events)).toContain(LudoRuntimeEventType.TOKEN_CAPTURED);
    expect(r.getState().game.phase).toBe(LudoMatchPhase.PLAYING);
  });

  it('with no capture available any move is fine', () => {
    const r = runtime('LUDO_MISSED_CAPTURE_V1', [10, 20], [45], [2]);
    roll(r);
    expect(types(move(r, 'RED-2').events)).not.toContain(LudoRuntimeEventType.CAPTURE_MISSED);
    expect(r.getState().game.phase).toBe(LudoMatchPhase.PLAYING);
  });

  it('bringing a token home instead is a choice, not a miss, and earns its extra roll', () => {
    const r = runtime('LUDO_MISSED_CAPTURE_V1', [10, 54, 20], [38], [2]);
    roll(r);
    const events = types(move(r, 'RED-2').events);
    expect(events).not.toContain(LudoRuntimeEventType.CAPTURE_MISSED);
    expect(events).toContain(LudoRuntimeEventType.EXTRA_ROLL_GRANTED);
    const { game } = r.getState();
    expect(game).toMatchObject({ phase: LudoMatchPhase.PLAYING, currentPlayerId: 'p1' });
    expect(game.players[0].tokens[1].state).toBe(LudoTokenState.FINISHED);
    expect(game.crowningExcusesMiss).toBe(true); // kept through the move
  });

  it('only the finish counts: a step along the home path still loses', () => {
    const r = runtime('LUDO_MISSED_CAPTURE_V1', [10, 53], [38], [2]);
    roll(r);
    expect(types(move(r, 'RED-2').events)).toContain(LudoRuntimeEventType.CAPTURE_MISSED);
  });

  it('a match from before that keeps its rule: coming home loses too', () => {
    const state = runtime('LUDO_MISSED_CAPTURE_V1', [10, 54], [38], [2]).getState();
    delete state.game.crowningExcusesMiss;
    const r = LudoMatchRuntime.restore(state, new FixedDiceProvider([2]));
    roll(r);
    expect(types(move(r, 'RED-2').events)).toContain(LudoRuntimeEventType.CAPTURE_MISSED);
  });

  it('a timeout captures, unless coming home wins the game', () => {
    const timedOut = (red: number[]) => {
      const game = position('LUDO_MISSED_CAPTURE_V1', red, [38]);
      return chooseTimeoutMove(
        { ...game, diceValue: 2, legalTokenIds: new LudoEngine().getLegalTokenIds(game, 'p1', 2) },
        'p1',
      );
    };
    expect(timedOut([10, 54])).toBe('RED-1');
    expect(timedOut([10, 54, 56, 56])).toBe('RED-1'); // only the third home
    const goalOne = { ...position('LUDO_MISSED_CAPTURE_V1', [10, 54], [38]), tokensToWin: 1 };
    expect(
      chooseTimeoutMove({ ...goalOne, diceValue: 2, legalTokenIds: ['RED-1', 'RED-2'] }, 'p1'),
    ).toBe('RED-2');
  });

  it('moves played for someone (timeouts, bots) always take the capture', () => {
    const engine = new LudoEngine();
    const missed = position('LUDO_MISSED_CAPTURE_V1', [10, 20], [38]);
    expect(engine.getChoosableMoves(missed, 'p1', 2).map((m) => m.tokenId)).toEqual(['RED-1']);
    const classic = position('LUDO_CLASSIC_V3', [10, 20], [38]);
    expect(engine.getChoosableMoves(classic, 'p1', 2).map((m) => m.tokenId)).toEqual([
      'RED-1',
      'RED-2',
    ]);
  });
});

describe('open stacks: no walls', () => {
  const T = LudoRuntimeEventType;
  const red = (r: LudoMatchRuntime) => r.getState().game.players[0].tokens.map((t) => t.progress);
  const yellow = (r: LudoMatchRuntime) =>
    r.getState().game.players[1].tokens.map((t) => t.progress);

  it.each(['LUDO_CLASSIC_V3', 'LUDO_NO_CAPTURE_V1', 'LUDO_MISSED_CAPTURE_V1'] as const)(
    '%s: passes two together, and may sit on their square',
    (version) => {
      const pass = runtime(version, [10, 20], [38, 38], [3]);
      roll(pass);
      move(pass, 'RED-1');
      expect(red(pass).slice(0, 2)).toEqual([13, 20]);

      const sit = runtime(version, [10, 20], [38, 38], [2]);
      roll(sit);
      const events = types(move(sit, 'RED-1').events);
      expect(events).not.toContain(T.TOKEN_CAPTURED);
      expect(events).not.toContain(T.CAPTURE_MISSED);
      expect(red(sit).slice(0, 2)).toEqual([12, 20]);
      expect(yellow(sit)).toEqual([38, 38, -1, -1]);
      expect(sit.getState().game.currentPlayerId).toBe('p2'); // no bonus
    },
  );

  it('sits as the fourth beside its own token', () => {
    const r = runtime('LUDO_CLASSIC_V3', [10, 12], [38, 38], [2]);
    roll(r);
    move(r, 'RED-1');
    expect(red(r).slice(0, 2)).toEqual([12, 12]);
    expect(yellow(r)).toEqual([38, 38, -1, -1]);
  });

  it('a token left alone by its partner is sent back by the next landing', () => {
    // RED-2 already sits at 12; one yellow left, the other stayed.
    const r = runtime('LUDO_CLASSIC_V3', [10, 12], [38, 41], [2]);
    roll(r);
    expect(types(move(r, 'RED-1').events)).toContain(T.TOKEN_CAPTURED);
    expect(yellow(r)).toEqual([-1, 41, -1, -1]);
  });

  it('with two other players there, only the lone token goes back', () => {
    const game = createInitialLudoState('m1', ['p1', 'p2', 'p3'], 'LUDO_CLASSIC_V3');
    const put = (player: number, token: number, square: number) => {
      const starts = { RED: 0, GREEN: 13, YELLOW: 26, BLUE: 39 } as Record<string, number>;
      const t = game.players[player].tokens[token];
      t.state = LudoTokenState.ACTIVE;
      t.progress = (square - starts[t.color] + 52) % 52;
    };
    put(0, 0, 10);
    put(1, 0, 12);
    put(1, 1, 12);
    put(2, 0, 12);
    const moves = new LudoEngine().getLegalMoves(game, 'p1', 2);
    expect(moves[0].capturedTokenIds).toEqual([game.players[2].tokens[0].id]);
  });

  it('skipping a protected pair is not a missed capture', () => {
    const r = runtime('LUDO_MISSED_CAPTURE_V1', [10, 20], [38, 38], [2]);
    roll(r);
    expect(types(move(r, 'RED-2').events)).not.toContain(T.CAPTURE_MISSED);
  });

  it('leaves a start square held by two others open', () => {
    const r = runtime('LUDO_CLASSIC_V3', [], [26, 26], [6]); // yellow at global 0
    roll(r);
    expect(red(r)).toEqual([0, -1, -1, -1]);
  });
});

describe('tokens on the same square move by themselves', () => {
  const T = LudoRuntimeEventType;
  const red = (r: LudoMatchRuntime) => r.getState().game.players[0].tokens.map((t) => t.progress);

  it('moves one of two on a square when the others are home', () => {
    const home = boardFor('LUDO_CLASSIC_V3').finish;
    const r = runtime('LUDO_CLASSIC_V3', [home, home, 10, 10], [], [3]);
    const events = types(roll(r).events);
    expect(events).toContain(T.TOKEN_MOVED);
    expect(events).not.toContain(T.LEGAL_MOVES_READY);
    expect(red(r)).toEqual([home, home, 13, 10]);
  });

  it('asks when another token can move, or a six also opens the yard', () => {
    for (const [tokens, die] of [
      [[10, 10, 20], 3],
      [[10, 10], 6],
    ] as Array<[number[], number]>) {
      const r = runtime('LUDO_CLASSIC_V3', tokens, [], [die]);
      expect(types(roll(r).events)).toContain(T.LEGAL_MOVES_READY);
    }
  });
});
