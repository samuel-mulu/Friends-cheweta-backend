import { LudoGameState, LudoTokenState, rulesFor, tokensToWinOf } from '../../games/ludo/domain';
import { LudoEngine } from '../../games/ludo/engine';
import { HeuristicBot } from '../../games/ludo/simulation/bots';

const engine = new LudoEngine();

/**
 * The token the server moves for a player whose turn timed out. Plays like an
 * experienced player (captures, getting home, safety) rather than picking the
 * first id alphabetically, so an absent player is not punished twice.
 * Deterministic per state so a retried timeout replays the same move.
 */
export function chooseTimeoutMove(game: LudoGameState, playerId: string): string | null {
  if (game.diceValue === null || game.legalTokenIds.length === 0) return null;
  // Choosable: under "forget to send back and you lose" an absent player is
  // never made to forfeit — a capture is always taken when one exists, unless
  // bringing a token home wins the game.
  let legal = engine
    .getChoosableMoves(game, playerId, game.diceValue)
    .filter((move) => game.legalTokenIds.includes(move.tokenId));
  if (legal.length === 0) return null;
  const captures = legal.filter((move) => move.capturedTokenIds.length > 0);
  if (rulesFor(game.rulesVersion).missedCaptureLoses && captures.length > 0) {
    const tokens = game.players.find((p) => p.userId === playerId)?.tokens ?? [];
    const home = tokens.filter((token) => token.state === LudoTokenState.FINISHED).length;
    const crowning = legal.filter((move) => move.capturedTokenIds.length === 0);
    legal = home + 1 >= tokensToWinOf(game) && crowning.length > 0 ? crowning : captures;
  }
  if (legal.length === 1) return legal[0].tokenId;
  return new HeuristicBot(game.version).chooseMove(game, playerId, game.diceValue, legal).tokenId;
}
