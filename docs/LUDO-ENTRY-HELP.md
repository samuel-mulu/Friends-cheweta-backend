# Ludo: more sixes (six help)

Every Ludo match created from this release on (free and paid) plays with this
rule. Players see it in How to Play ("More sixes for everyone"). It replaces the
help to get the first token out (24 December 2026).

## The rule

The chance of a six on the roll that opens a player's turn rises with the number
of such rolls since that player's last six:

| Rolls without a six | 0 | 1 | 2 | 3 | 4 | 5 or more |
|---|---|---|---|---|---|---|
| No token out yet | 39% | 41% | 43% | 45% | 47% | 50% |
| After the first token out | 1/6 | 20% | 25% | 30% | 35% | 35% |

- Any six (extra rolls too) starts the row again. A six is never certain, and the
  faces 1 to 5 share the rest equally.
- Starting rolls and extra rolls (after a six, a capture or a token home) are a
  fair die and never count as a miss.
- "After the first token out" is for good, even if that token is captured.
- The same for every player, bot and timeout. Nothing depends on the stake, the
  account, the skill or the opponent.

## How it is built

- Odds: `src/games/ludo/domain/ludo.entry-odds.ts` (`sixTicketsFor`). A turn-opening
  roll draws one of 3,000 equally likely numbers with `crypto.randomInt(3000)`, five
  to a ticket of 600, so 1 to 5 are exactly equal at 39% too.
- State: `sixHelp` (`misses` per player, `out`, and `bonus` = the roll due is an
  extra roll), saved with every checkpoint.
- Audit: the `DICE_ROLLED` event of a turn-opening roll carries `sixTickets` (the
  odds used). New matches store `Match.ruleset = 'TRADITIONAL_SIX_HELP'`.
- Older matches finish under their own rule: with `entryMisses` (help until the
  first token out), or with neither field (a fair die).

## Effect

Real engine, heuristic bots, 30 December 2026: a six on 24.1-24.6% of
turn-opening rolls (fair die: 16.7%); 99 of 100 waits for a six are 12 turns or
less (20-23). Raw results: `ludo-entry-fairness-research/six-help-results-2026-12-30`.

31 December 2026, row for no token out raised to 39-50%: a six on 25.0-25.8% of
turn-opening rolls over a whole match; first token's six on the first turn 39% (was
17%), within three turns 79% (was 50%), after 2.4 turns on average (was 3.9). Seats and
starter win equally often within the error. Matches running at deploy take the new row.
