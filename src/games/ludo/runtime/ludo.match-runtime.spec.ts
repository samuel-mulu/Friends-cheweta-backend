import { FixedDiceProvider } from '../dice';
import { LudoMatchPhase, LudoTokenState, LudoTurnPhase, createInitialLudoState } from '../domain';
import { LudoMatchRuntime, LudoRuntimeEventType } from './index';

function finishStartingRoll(runtime: LudoMatchRuntime, first = 'p1', second = 'p2'): void {
  runtime.execute({
    type: 'ROLL_FOR_START',
    commandId: 'start-1',
    playerId: first,
    expectedVersion: runtime.getState().game.version,
  });
  runtime.execute({
    type: 'ROLL_FOR_START',
    commandId: 'start-2',
    playerId: second,
    expectedVersion: runtime.getState().game.version,
  });
}

describe('LudoMatchRuntime', () => {
  it('uses highest pre-roll to choose the starting player', () => {
    const runtime = new LudoMatchRuntime('m1', ['p1', 'p2'], new FixedDiceProvider([2, 5]));
    finishStartingRoll(runtime);
    const state = runtime.getState().game;
    expect(state.phase).toBe(LudoMatchPhase.PLAYING);
    expect(state.currentPlayerId).toBe('p2');
    expect(state.turnPhase).toBe(LudoTurnPhase.WAITING_FOR_ROLL);
  });

  it('rerolls only tied leaders in starting-player selection', () => {
    const runtime = new LudoMatchRuntime(
      'm1',
      ['p1', 'p2', 'p3'],
      new FixedDiceProvider([5, 5, 2, 3, 6]),
    );
    for (const playerId of ['p1', 'p2', 'p3']) {
      runtime.execute({
        type: 'ROLL_FOR_START',
        commandId: `r-${playerId}`,
        playerId,
        expectedVersion: runtime.getState().game.version,
      });
    }
    expect(runtime.getState().startingRoll.candidatePlayerIds).toEqual(['p1', 'p2']);
    for (const playerId of ['p1', 'p2']) {
      runtime.execute({
        type: 'ROLL_FOR_START',
        commandId: `rr-${playerId}`,
        playerId,
        expectedVersion: runtime.getState().game.version,
      });
    }
    expect(runtime.getState().game.currentPlayerId).toBe('p2');
  });

  describe('leaving while choosing who starts', () => {
    const resign = (runtime: LudoMatchRuntime, playerId: string) =>
      runtime.execute({
        type: 'RESIGN',
        commandId: `leave-${playerId}`,
        playerId,
        expectedVersion: runtime.getState().game.version,
      });
    const rollForStart = (runtime: LudoMatchRuntime, playerId: string) =>
      runtime.execute({
        type: 'ROLL_FOR_START',
        commandId: `start-${playerId}`,
        playerId,
        expectedVersion: runtime.getState().game.version,
      });

    it('with two players the one who stays wins', () => {
      const runtime = new LudoMatchRuntime('m1', ['p1', 'p2'], new FixedDiceProvider([4]));
      rollForStart(runtime, 'p2');
      const result = resign(runtime, 'p1');
      expect(result.state.game.phase).toBe(LudoMatchPhase.FINISHED);
      expect(result.state.game.winnerOrder).toEqual(['p2', 'p1']);
      expect(result.events.map((event) => event.type)).toContain(
        LudoRuntimeEventType.PLAYER_RESIGNED,
      );
    });

    it('with more players the others roll on, and a finished round starts the match', () => {
      const runtime = new LudoMatchRuntime('m1', ['p1', 'p2', 'p3'], new FixedDiceProvider([3, 5]));
      rollForStart(runtime, 'p1');
      rollForStart(runtime, 'p2');
      // p3 leaves before rolling: p1 and p2 have rolled, so p2 (5) starts.
      const result = resign(runtime, 'p3');
      expect(result.state.game.phase).toBe(LudoMatchPhase.PLAYING);
      expect(result.state.game.currentPlayerId).toBe('p2');
      expect(result.state.resignedPlayerIds).toEqual(['p3']);
    });

    it('a leaver who already rolled is dropped from the round', () => {
      const runtime = new LudoMatchRuntime(
        'm1',
        ['p1', 'p2', 'p3'],
        new FixedDiceProvider([6, 2, 4]),
      );
      rollForStart(runtime, 'p1');
      resign(runtime, 'p1');
      const roll = runtime.getState().startingRoll;
      expect(roll.candidatePlayerIds).toEqual(['p2', 'p3']);
      expect(roll.rolls).toEqual({});
      rollForStart(runtime, 'p2');
      rollForStart(runtime, 'p3');
      expect(runtime.getState().game.currentPlayerId).toBe('p3');
    });
  });

  it('treats a retried command as stale (persistence layer owns idempotency)', () => {
    const runtime = new LudoMatchRuntime('m1', ['p1', 'p2'], new FixedDiceProvider([4, 2]));
    const command = {
      type: 'ROLL_FOR_START' as const,
      commandId: 'same-command',
      playerId: 'p1',
      expectedVersion: 0,
    };
    runtime.execute(command);
    expect(() => runtime.execute(command)).toThrow('MATCH_VERSION_CONFLICT');
  });

  it('rejects stale expectedVersion', () => {
    const runtime = new LudoMatchRuntime('m1', ['p1', 'p2'], new FixedDiceProvider([4]));
    runtime.execute({ type: 'ROLL_FOR_START', commandId: 'a', playerId: 'p1', expectedVersion: 0 });
    expect(() =>
      runtime.execute({
        type: 'ROLL_FOR_START',
        commandId: 'b',
        playerId: 'p2',
        expectedVersion: 0,
      }),
    ).toThrow('MATCH_VERSION_CONFLICT');
  });

  it('passes the turn after three non-six tries while all tokens remain in base', () => {
    const runtime = new LudoMatchRuntime(
      'm1',
      ['p1', 'p2'],
      new FixedDiceProvider([6, 1, 3, 2, 4]),
    );
    finishStartingRoll(runtime);
    const roll = (n: number) =>
      runtime.execute({
        type: 'ROLL_DICE',
        commandId: `roll-${n}`,
        playerId: 'p1',
        expectedVersion: runtime.getState().game.version,
      });
    roll(1);
    roll(2);
    expect(runtime.getState().game.currentPlayerId).toBe('p1'); // still trying
    const result = roll(3);
    expect(result.events.some((event) => event.type === LudoRuntimeEventType.NO_LEGAL_MOVE)).toBe(
      true,
    );
    expect(runtime.getState().game.currentPlayerId).toBe('p2');
    expect(runtime.getState().game.turnPhase).toBe(LudoTurnPhase.WAITING_FOR_ROLL);
  });

  it('forfeits the third consecutive six before a third move', () => {
    const runtime = new LudoMatchRuntime(
      'm1',
      ['p1', 'p2'],
      new FixedDiceProvider([6, 1, 6, 6, 6]),
    );
    finishStartingRoll(runtime);

    runtime.execute({
      type: 'ROLL_DICE',
      commandId: 'g1',
      playerId: 'p1',
      expectedVersion: runtime.getState().game.version,
    });
    runtime.execute({
      type: 'MOVE_TOKEN',
      commandId: 'g2',
      playerId: 'p1',
      tokenId: 'RED-1',
      expectedVersion: runtime.getState().game.version,
    });
    runtime.execute({
      type: 'ROLL_DICE',
      commandId: 'g3',
      playerId: 'p1',
      expectedVersion: runtime.getState().game.version,
    });
    runtime.execute({
      type: 'MOVE_TOKEN',
      commandId: 'g4',
      playerId: 'p1',
      tokenId: 'RED-1',
      expectedVersion: runtime.getState().game.version,
    });
    const third = runtime.execute({
      type: 'ROLL_DICE',
      commandId: 'g5',
      playerId: 'p1',
      expectedVersion: runtime.getState().game.version,
    });

    expect(
      third.events.some((event) => event.type === LudoRuntimeEventType.THIRD_SIX_FORFEITED),
    ).toBe(true);
    expect(runtime.getState().game.currentPlayerId).toBe('p2');
    expect(runtime.getState().game.consecutiveSixes).toBe(0);
  });

  it('finishes a 1v1 match when one player gets all four tokens home', () => {
    const game = createInitialLudoState('m1', ['p1', 'p2']);
    game.phase = LudoMatchPhase.PLAYING;
    game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
    game.currentPlayerId = 'p1';
    game.players[0].tokens.forEach((token, index) => {
      token.state = index === 0 ? LudoTokenState.HOME_PATH : LudoTokenState.FINISHED;
      token.progress = index === 0 ? 56 : 57;
    });

    const runtime = LudoMatchRuntime.restore(
      {
        game,
        startingRoll: { round: 1, candidatePlayerIds: ['p1', 'p2'], rolls: {} },
        resignedPlayerIds: [],
      },
      new FixedDiceProvider([1]),
    );

    runtime.execute({ type: 'ROLL_DICE', commandId: 'roll', playerId: 'p1', expectedVersion: 0 });
    const result = runtime.execute({
      type: 'MOVE_TOKEN',
      commandId: 'move',
      playerId: 'p1',
      tokenId: 'RED-1',
      expectedVersion: 1,
    });
    expect(result.events.some((event) => event.type === LudoRuntimeEventType.MATCH_FINISHED)).toBe(
      true,
    );
    expect(runtime.getState().game.phase).toBe(LudoMatchPhase.FINISHED);
    expect(runtime.getState().game.winnerOrder).toEqual(['p1', 'p2']);
  });

  describe('a player who is out leaves only shared-track tokens for the yard', () => {
    function runtimeWithMixedTokens(tokensToWin: number) {
      const game = createInitialLudoState('m1', ['p1', 'p2', 'p3'], 'LUDO_CLASSIC_V3', {
        tokensToWin,
      });
      game.phase = LudoMatchPhase.PLAYING;
      game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
      game.currentPlayerId = 'p1';
      const [lane, track, finished, base] = game.players[0].tokens;
      lane.state = LudoTokenState.HOME_PATH;
      lane.progress = 55;
      track.state = LudoTokenState.ACTIVE;
      track.progress = 20;
      finished.state = LudoTokenState.FINISHED;
      finished.progress = 56;
      void base;
      return LudoMatchRuntime.restore(
        {
          game,
          startingRoll: { round: 1, candidatePlayerIds: ['p1', 'p2', 'p3'], rolls: {} },
          resignedPlayerIds: [],
        },
        new FixedDiceProvider([1]),
      );
    }

    it('on reaching the goal, home-lane tokens stay in the lane', () => {
      const runtime = runtimeWithMixedTokens(2);
      runtime.execute({ type: 'ROLL_DICE', commandId: 'roll', playerId: 'p1', expectedVersion: 0 });
      const result = runtime.execute({
        type: 'MOVE_TOKEN',
        commandId: 'move',
        playerId: 'p1',
        tokenId: 'RED-1',
        expectedVersion: 1,
      });
      const finishedEvent = result.events.find(
        (e) => e.type === LudoRuntimeEventType.PLAYER_FINISHED,
      );
      expect(finishedEvent?.tokenIds).toEqual(['RED-2']);
      const tokens = runtime.getState().game.players[0].tokens;
      expect(tokens[0]).toMatchObject({ state: LudoTokenState.FINISHED, progress: 56 });
      expect(tokens[1]).toMatchObject({ state: LudoTokenState.BASE, progress: -1 });
      expect(tokens[2]).toMatchObject({ state: LudoTokenState.FINISHED, progress: 56 });
    });

    it('on resigning, home-lane tokens stay in the lane', () => {
      const runtime = runtimeWithMixedTokens(4);
      const result = runtime.execute({
        type: 'RESIGN',
        commandId: 'resign',
        playerId: 'p1',
        expectedVersion: 0,
      });
      const resigned = result.events.find((e) => e.type === LudoRuntimeEventType.PLAYER_RESIGNED);
      expect(resigned?.tokenIds).toEqual(['RED-2']);
      const tokens = runtime.getState().game.players[0].tokens;
      expect(tokens[0]).toMatchObject({ state: LudoTokenState.HOME_PATH, progress: 55 });
      expect(tokens[1]).toMatchObject({ state: LudoTokenState.BASE, progress: -1 });
    });
  });

  describe('3–4 players: the winner takes the pot', () => {
    function fourPlayerRuntime() {
      const game = createInitialLudoState('m1', ['p1', 'p2', 'p3', 'p4']);
      game.phase = LudoMatchPhase.PLAYING;
      game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
      game.currentPlayerId = 'p1';
      // p1 is one step from home with the other three already there.
      game.players[0].tokens.forEach((token, index) => {
        token.state = index === 0 ? LudoTokenState.HOME_PATH : LudoTokenState.FINISHED;
        token.progress = index === 0 ? 56 : 57;
      });
      // p3 has one token home; p4 is further along the track than p2.
      game.players[2].tokens[0].state = LudoTokenState.FINISHED;
      game.players[2].tokens[0].progress = 57;
      game.players[3].tokens[0].state = LudoTokenState.ACTIVE;
      game.players[3].tokens[0].progress = 30;
      game.players[1].tokens[0].state = LudoTokenState.ACTIVE;
      game.players[1].tokens[0].progress = 10;
      return LudoMatchRuntime.restore(
        {
          game,
          startingRoll: { round: 1, candidatePlayerIds: ['p1', 'p2', 'p3', 'p4'], rolls: {} },
          resignedPlayerIds: [],
        },
        new FixedDiceProvider([1]),
      );
    }

    it('the match ends at the first winner; the rest are ranked by progress', () => {
      const runtime = fourPlayerRuntime();
      runtime.execute({ type: 'ROLL_DICE', commandId: 'roll', playerId: 'p1', expectedVersion: 0 });
      runtime.execute({
        type: 'MOVE_TOKEN',
        commandId: 'move',
        playerId: 'p1',
        tokenId: 'RED-1',
        expectedVersion: 1,
      });
      const game = runtime.getState().game;
      expect(game.phase).toBe(LudoMatchPhase.FINISHED);
      expect(game.winnerOrder).toEqual(['p1', 'p3', 'p4', 'p2']);
    });

    it('one player leaving does not end it: the other three play on', () => {
      const runtime = fourPlayerRuntime();
      runtime.execute({ type: 'RESIGN', commandId: 'leave', playerId: 'p2', expectedVersion: 0 });
      const game = runtime.getState().game;
      expect(game.phase).toBe(LudoMatchPhase.PLAYING);
      expect(game.currentPlayerId).toBe('p1');
      expect(game.winnerOrder).toEqual([]);
    });

    it('a resigned player still ranks last when the match ends', () => {
      const runtime = fourPlayerRuntime();
      runtime.execute({ type: 'RESIGN', commandId: 'leave', playerId: 'p3', expectedVersion: 0 });
      runtime.execute({ type: 'ROLL_DICE', commandId: 'roll', playerId: 'p1', expectedVersion: 1 });
      runtime.execute({
        type: 'MOVE_TOKEN',
        commandId: 'move',
        playerId: 'p1',
        tokenId: 'RED-1',
        expectedVersion: 2,
      });
      expect(runtime.getState().game.winnerOrder).toEqual(['p1', 'p4', 'p2', 'p3']);
    });
  });

  it('resignation ends a 1v1 match with the opponent first', () => {
    const game = createInitialLudoState('m1', ['p1', 'p2']);
    game.phase = LudoMatchPhase.PLAYING;
    game.turnPhase = LudoTurnPhase.WAITING_FOR_ROLL;
    game.currentPlayerId = 'p1';
    const runtime = LudoMatchRuntime.restore(
      {
        game,
        startingRoll: { round: 1, candidatePlayerIds: ['p1', 'p2'], rolls: {} },
        resignedPlayerIds: [],
      },
      new FixedDiceProvider([1]),
    );
    runtime.execute({ type: 'RESIGN', commandId: 'resign', playerId: 'p1', expectedVersion: 0 });
    expect(runtime.getState().game.winnerOrder).toEqual(['p2', 'p1']);
    expect(runtime.getState().game.phase).toBe(LudoMatchPhase.FINISHED);
  });
});
