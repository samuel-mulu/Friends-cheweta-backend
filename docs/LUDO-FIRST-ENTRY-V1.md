# FIRST_ENTRY_V1: better first-entry odds (free practice experiment)

Status: experiment. Off by default. Zero-stake practice only. **Not approved for
matches with a stake**, and nothing in the settings can enable it there.

## The dice are not ordinary dice

Until a player brings out their first token, the roll that opens their turn is
**not** an independent, equal-chance die. The chance of a six depends on how many
entry turns that player has missed. Never describe these matches as "fair dice",
"random 1 to 6" or "provably fair". The app's How to Play sheet states the odds.

## Rules

Everything is `TRADITIONAL`: only a six brings a token out, one roll per turn, the
turn passes at once on a miss, a six, a capture or a token home gives one extra
roll at most, a third six in a row ends the turn, and a winning move gives nothing.

The one difference is the **entry roll**: the roll that opens the turn of a player
who has never brought a token out in this match.

| Entry turns missed so far | 0 | 1 | 2 | 3 | 4 | 5 | 6 or more |
|---|---|---|---|---|---|---|---|
| Six tickets out of 600 | 100 | 100 | 120 | 150 | 180 | 210 | 240 |
| Chance of a six | 16.67% | 16.67% | 20% | 25% | 30% | 35% | 40% |
| Chance of each of 1 to 5 | 16.67% | 16.67% | 16% | 15% | 14% | 13% | 12% |

- A six is never certain. No limit forces one.
- A miss is an entry roll of 1 to 5. A six that cannot leave the yard (an opponent's
  blockade on the start square) is not a miss and does not reset anything.
- The player's first token out ends the help for the whole match. Being sent back
  to the yard, or finishing tokens, does not bring it back.
- Always ordinary dice: the starting roll, every extra roll, every roll after the
  first token is out.
- People, practice bots and turns played on a timeout have the same odds.

Over the long run a player waits 4.27 turns on average for the first token, against
6 with ordinary dice. 2.5% are still waiting after ten turns, against 16.2%.

## How it works

- Odds and the ticket-to-face rule: `src/games/ludo/domain/ludo.ruleset.ts`. They are
  fixed in code. There is no admin setting. Different odds need a new rule set id.
- One draw per roll from the operating system's secure generator
  (`randomInt(600)`, `CryptoDiceProvider.rollEntry`). `roll()` is unchanged.
- `game.entryMisses` holds the count (0 to 6) of each player who has not entered.
  A missing key means the help is over. It is saved with the rest of the match state,
  so reconnects, retries and a lost Redis keep both the count and the roll.
- The `DICE_ROLLED` event of an entry roll carries `sixTickets`, so the match history
  shows the odds that were used. Other rolls do not have it.
- No migration, no extra database statement, no extra Redis command.

## Who can get it

All of these must be true:

1. The server runs with `LUDO_FIRST_ENTRY_PRACTICE=true` (default `false`).
2. `practice:start` asks for it with `ruleset: "FIRST_ENTRY_V1"`. Only an app built with
   `--dart-define=LUDO_FIRST_ENTRY_PRACTICE=true` does.
3. The match is free practice with a stake of 0. The runtime checks this again when it
   starts the match and refuses anything else (`LUDO_RULESET_NOT_ALLOWED`).

If the switch is off the request fails with `LUDO_RULESET_NOT_AVAILABLE`. It never
falls back to other dice without saying so. `LUDO_RULESET` cannot be set to this value.

## Turning it on and off

- On (test server first): deploy with the switch off, check normal practice, then set
  `LUDO_FIRST_ENTRY_PRACTICE=true` and restart.
- Off: set it to `false` and restart. New requests are refused. Matches already running
  finish under the rules they started with.
- **Before rolling the code back**, switch it off and wait until no experimental match is
  open. An older server does not know the rule set: it would finish a running match with
  ordinary dice, and start a waiting one as `LEGACY`. This finds open ones:

```sql
SELECT id, status FROM "Match"
WHERE ruleset = 'FIRST_ENTRY_V1' AND status NOT IN ('FINISHED', 'CANCELLED', 'ABORTED');
```

## Before any use with a stake

Needs an independent fairness review, the applicable regulatory approval and the
owner's separate authorization. It would also need a new rule set id and a code change.
