# Ludo: more sixes (six help)

Every Ludo match created from this release on (free and paid) plays with this
rule. Players see it in How to Play ("More sixes for everyone"). It replaces the
help to get the first token out (24 December 2026).

## The rule

The roll that opens a turn is a six **60%** of the time, in every turn of the
match, whether a token is out or not (since 1 January 2027; before that 39-50%
until the first token was out, then 1/6 to 35%).

- A six is never certain, and the faces 1 to 5 share the rest equally (8% each).
- Starting rolls and extra rolls (after a six, a capture or a token home) are a
  fair die and never count as a miss.
- The same for every player, bot and timeout. Nothing depends on the stake, the
  account, the skill or the opponent.

## How it is built

- Odds: `src/games/ludo/domain/ludo.entry-odds.ts` (`SIX_TICKETS`). A turn-opening
  roll draws one of 3,000 equally likely numbers with `crypto.randomInt(3000)`, five
  to a ticket of 600, so 1 to 5 are exactly equal at 60% too.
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

1 January 2027, 60% on every turn (bots, before -> after): six on turn-opening
rolls 25% -> 60%; turns per match, 4 tokens to win, 117 -> 77 (2 players) and 333 ->
221 (4 players); send-homes 3.2 -> 2.0 and 38 -> 38; three sixes in a row 7.4 -> 17
per 1,000 turns. Seats stay equal. Matches running at deploy take the new chance.
