# Ludo: help to get the first token out

Every Ludo match created from this release on (free and paid) plays with this
rule. Players see it in How to Play ("Help to get out").

## The rule

Only a six brings a token out, one roll per turn, as before. While a player has
no token out yet, each turn they miss a six raises the chance of a six on the
roll that opens their next turn:

| Missed turns | 0 | 1 | 2 | 3 | 4 | 5 | 6 or more |
|---|---|---|---|---|---|---|---|
| Chance of a six | 1/6 | 1/6 | 20% | 25% | 30% | 35% | 40% |

- The faces 1 to 5 share the rest equally. A six is never certain.
- The help ends for good with the player's first token out (even if that token
  is captured later or reaches home). Every other roll is a fair die, 1/6 per
  face: the starting rolls (who goes first), bonus rolls, and all rolls after
  the first token is out.
- The same for every player, bot and timeout. Nothing depends on the stake, the
  account or the opponent.

## How it is built

- Odds: `src/games/ludo/domain/ludo.entry-odds.ts`. An entry roll draws one of
  600 equally likely tickets with `crypto.randomInt(600)`; the first N tickets
  are a six (N = 100, 100, 120, 150, 180, 210, 240).
- State: `entryMisses` (missed turns per player with no token out) in the match
  state, saved with every checkpoint. A player's key is removed at their first
  token out.
- Audit: a helped roll's `DICE_ROLLED` event carries `sixTickets` (the odds
  used). New matches store `Match.ruleset = 'TRADITIONAL_ENTRY_HELP'`.
- Matches created before this release have no `entryMisses`: they finish with a
  fair die for every roll.

## Effect (real engine, heuristic bots, 5,000 matches per case, 2026-12-24)

| | Fair die | With the help |
|---|---|---|
| First token out within 6 turns | 67% | 81% |
| Still no token out after 10 turns | 16% | 2.4% |
| Average turns to get out | 6.0 | 4.2 |
| Sixes after the first token is out | 16.7% | 16.7% |

Turn-order win shares and captures per match did not change beyond noise.
