# Ethiopian Dama (ዳማ) — rules versions `DAMA_ET_V1` (ታንከኛ) and `DAMA_ET_FORWARD_V1` (እግረኛ)

The server is authoritative: clients only ever send a move path, and the server
accepts it only if it is one of the legal moves below.

| Rule | DAMA_ET_V1 |
|---|---|
| Board | 8×8, play on the dark squares only (32). a1 (index 0) is dark. |
| Squares | index `row * 8 + col`; row 0 = Light's back rank, row 7 = Dark's. |
| Pieces | 12 each. Light on rows 0–2, Dark on rows 5–7. Light moves first; colours are assigned randomly per match. |
| Man move | one step diagonally forward to an empty square. |
| Man capture | short jump over an adjacent enemy piece, forward **and backward**. |
| Compulsory capture | if any capture exists, a capture must be played. |
| Max capture | only the sequences capturing the most pieces are legal (every piece counts 1). Equal maxima: player's choice. |
| Multi-capture | captured pieces stay on the board until the move ends: they block, and none can be jumped twice. |
| Promotion | a man that **ends** its move on the far row becomes a king. Passing the far row mid-capture does not crown it. |
| King | flies: slides any distance diagonally; captures an enemy at any distance on a clear line and may land on any empty square beyond it. |
| Win | the opponent has no pieces, or no legal move (being blocked is a loss), or resigns. |
| Draw | 13 moves each (`DRAW_MOVES_EACH`) with no capture and no man moving; 1 king vs 1 king at once. Never while the side to move has a capture. Or by agreement (below). Each player gets the stake back less the platform fee on it (the fee is shared). Matches started before these rules keep theirs: no `drawRules` in the state means the limits by board of `damaDrawLimit` (15, 10 or 5 moves each) and no offers; no `drawLimit` either means 40 plies, full refund. |
| Timer | per move (game mode setting). A timeout plays a legal move for the player and adds a strike; 3 strikes forfeit. |

## Draw by agreement

- From 10 moves each or less before the draw, or at once when 6 pieces or less are
  left in all and both sides have a king, a player may offer one, on either
  turn (`dama:draw_offer`). The opponent answers with `dama:draw_accept` or
  `dama:draw_decline`. Accepting ends the game as a draw (`DRAW_AGREED`), with
  the same shared fee. Offering while the opponent's offer is open accepts it.
- Nobody can end the game alone. A refusal, 10 seconds without an answer, the
  opponent's move, a capture or a man moving all end the offer.
- At most 3 offers per player and game, at least 3 of their own moves apart.
- Offers and answers never touch the turn clock. They raise the state's version
  but not `boardVersion`, so a move already on its way is still accepted.
- An app from before these events resyncs and plays on; it can't see offers.
- Practice: the computer agrees unless it is ahead (a king counts as 3 men).

## Types (rules versions)

Each game mode (stake) picks one; a match plays its mode's rules.

| Type | Rules version | Men capture | Kings |
|---|---|---|---|
| ታንከኛ (tankegna) | `DAMA_ET_V1` | forward **and backward** (table above) | fly, all directions |
| እግረኛ (egregna) | `DAMA_ET_FORWARD_V1` | **forward only**, every jump of a multi-capture too | unchanged: fly, all directions |

Everything else (compulsory maximum capture, promotion, draw rule, timer) is
the same. Under እግረኛ a man with only a backward jump available has no capture,
so it moves normally. Custom lobby stakes are per type (`DAMA_CUSTOM_<amt>`
for ታንከኛ, `DAMA_CUSTOM_<amt>_FWD` for እግረኛ); practice takes the type too.

"Huffing" (blowing away a piece that failed to capture) exists only as its own
capture choice (below). Under compulsory capture illegal moves are impossible and the app highlights pieces that must capture.

### Free capture (መብላት በምርጫ)

Players choose in the lobby, for either type: compulsory capture (መብላት ግዴታ,
everything above) or free capture. They only meet players who chose the same.

| Type | Free-capture version |
|---|---|
| ታንከኛ | `DAMA_ET_FREE_V1` |
| እግረኛ | `DAMA_ET_FORWARD_FREE_V1` |

- A capture never has to be played: any quiet move is legal too, with no penalty.
- There is no "take the most", and a multi-capture may stop after any jump. A
  man that stops on the far row is crowned.
- Draw: at the board's limit, a player who has a capture gets one last turn to
  play it. Not capturing then is a draw.
- The app sends the whole path in one move. If the time is nearly up in the
  middle of a multi-capture it sends the jumps already made. If the phone is
  offline by then, the timeout plays an automatic move as usual.
- No admin stake is needed: `DAMA_CUSTOM_<amt>_FREE` / `DAMA_CUSTOM_<amt>_FWD_FREE`
  are modelled on a catalog stake of the same type. Admin stakes work too.
- Money games need an app with the `dama-free-capture` feature
  (`PAID_RULES_FEATURES`); the lobby snapshot says `freeCapture: true`.

### Forgot to capture (የረሳ ይበላል)

The third capture choice: free capture, where the opponent may punish a miss
("huffing"). Versions `DAMA_ET_CLAIM_V1` (ታንከኛ) and `DAMA_ET_FORWARD_CLAIM_V1`
(እግረኛ). Everything of free capture applies, and:

- A move that takes fewer pieces than the most possible is a miss. The missed
  pieces are those that could have taken the most (where they stand now).
- Before their own next move the opponent may claim **one** piece, once
  (`dama:claim { square }`). Right: it is taken off and the claimer still moves.
  Wrong: nothing happens and there is no second try that turn. After their move
  the miss is gone.
- The clock keeps running, and a claim does not reset strikes.
- A claim counts as a capture for the draw limit. If it leaves the claimer no
  move at all, the turn passes to the other player.
- A move that ends the game ends it: a miss in it can't be claimed.
- A timeout plays a capture that takes the most, so it leaves nothing to claim.
- Phones are never told that something was missed: the squares live in the
  runtime state's `secret`, and `game.claimOpen` only says the try is unused.
- Money games need an app with the `dama-claim` feature; the lobby snapshot
  says `captureClaim: true`. No admin stake is needed (`..._CLAIM`,
  `..._FWD_CLAIM`).

## Wire format

- Board: a 64-character string, `.` empty, `l`/`L` light man/king, `d`/`D` dark man/king.
- Move: `{ path: number[], captured: number[] }`; `path[0]` is the start square,
  then every landing square of a multi-capture.

## Tools

- `npm run fuzz:dama [games]` — random games; invariants are checked on every ply.
- `npm run bots:dama [games]` — practice levels against each other
  (EASY random, NORMAL minimax depth 2, HARD minimax depth 4).
