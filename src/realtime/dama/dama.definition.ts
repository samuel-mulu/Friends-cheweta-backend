import { randomInt } from 'node:crypto';
import { DamaPhase, isDamaRulesVersion } from '../../games/dama/domain';
import {
  DamaMatchRuntimeState,
  DamaRuntimeCommand,
  DamaRuntimeEvent,
  carefulMoves,
  colorOfPlayer,
  createDamaMatch,
  currentLegalMoves,
  executeDamaCommand,
} from '../../games/dama/runtime';
import { MinimaxDamaBot } from '../../games/dama/simulation';
import { DAMA_EVENT_NAMES } from '../realtime-publisher.service';
import { TurnGameDefinition } from '../turn-game/turn-game.definition';

export const DAMA_GAME_CODE = 'DAMA';

/** Ethiopian Dama on the shared turn-game runtime. */
export const DAMA_GAME: TurnGameDefinition<
  DamaMatchRuntimeState,
  DamaRuntimeCommand,
  DamaRuntimeEvent
> = {
  code: DAMA_GAME_CODE,
  key: 'dama',
  eventNames: DAMA_EVENT_NAMES,
  defaultTurnSeconds: 40,
  isRulesVersion: isDamaRulesVersion,
  // Colours are drawn fairly: whoever gets Light moves first. The rules
  // (ታንከኛ or እግረኛ) come from the match's game mode.
  create: (matchId, [a, b], rulesVersion) => {
    const light = randomInt(2);
    return createDamaMatch(
      matchId,
      light === 0 ? a : b,
      light === 0 ? b : a,
      isDamaRulesVersion(rulesVersion) ? rulesVersion : undefined,
    );
  },
  execute: (state, command) => executeDamaCommand(state, command),
  isFinished: (state) => state.game.phase === DamaPhase.FINISHED,
  // A timed-out player gets a sensible move (one-ply search), not a random one.
  autoCommand: (state, playerId) => ({
    type: 'MOVE',
    path: new MinimaxDamaBot(1, state.game.version + 1).choose(
      state.game,
      colorOfPlayer(state.game, playerId),
      carefulMoves(state.game.rulesVersion, currentLegalMoves(state)),
    ).path,
  }),
  // A move opens the claim for the next player, so closed on one's own turn
  // means the claim was just used. A draw offer or answer leaves the board's
  // version behind.
  keepsClock: ({ game }) =>
    game.claimOpen === false || game.version > (game.boardVersion ?? game.version),
  resignCommand: () => ({ type: 'RESIGN' }),
  publicState: (state) => ({ game: state.game }),
  playerInfo: (state, userId) => ({
    color: state.game.players.find((p) => p.userId === userId)?.color ?? null,
  }),
  snapshotExtras: (state) => ({ legalMoves: currentLegalMoves(state) }),
};
