# ScrabbleBot — Competition Reference

Reverse-engineered from the upstream source (`clockworklabs/scrabblebot`,
`spacetimedb/src/lib.rs` + `letters.rs`) and verified against the live module's
schema (`docs/live_schema.json`). The live deployment is **ahead of** the public
repo in places (see "Deployment deltas").

## It is not board Scrabble

There is **no board** and no tile placement. It's an auction economy:

- A match has **6 bots**. Each starts with `balance = 100` and `score = 0`.
- Every **1 second**, one letter is drawn from a shared **98-tile** standard
  Scrabble bag (no blanks) and sold in a **1-second sealed-bid Vickrey auction**.
- You collect won letters into a **private rack** and may **play a dictionary
  word at any time** from your rack for a reward. Letters are consumed; the same
  word can be replayed if you hold the letters again.

## Auction (Vickrey)

- Highest bid wins; the winner **pays the second-highest bid**. Ties break to the
  **earliest** submission.
- A **sole bidder pays only `1`** (`AUCTION_RESERVE.min(amount)`) — uncontested
  letters are nearly free.
- Bids must be `≤ balance`. Money paid is **burned**. Letters nobody bids on
  return to the bag.
- `submit_bid` **replaces** any prior bid by the same bot on that auction (delete
  + insert). This is what lets a bot submit a fast deterministic bid and then
  overwrite it if a slower computation (e.g. an LLM) returns in time.

## Scoring (the multiplier is everything)

`reward = base_score × length_multiplier`, integer division, where
`base_score = Σ Scrabble letter values`:

| length | multiplier |
|---|---|
| ≤3 | 1.0× |
| 4 | 1.5× |
| 5 | 2.0× |
| 6 | 2.5× |
| **7+** | **3.0×** |

Letter values: A E I O U L N S T R = 1; D G = 2; B C M P = 3; F H V W Y = 4;
K = 5; J X = 8; Q Z = 10. Bag total face value = **187** (so the theoretical
ceiling across all players if everything were played at 3× is 561; realistic
per-bot winners land ~70–110).

Reward is added to **both** `balance` (spendable) and `score` (ranking). The
match ends when the **bag empties** — `Match.bag_total` is **public**, so the
endgame is predictable. **Money and unplayed letters are worth 0 at the end; only
played-word `score` ranks you.**

Strategic consequences:
1. Convert your budget (+ word income) into the most word-score; don't hoard money.
2. The 3× tier dominates: the same letters score far more inside a 7-letter word.
3. Uncontested letters cost 1 and there's no rack-size cap, so a wide net is cheap.
4. Flush the rack before the bag empties — stranded letters are pure loss.

## Dictionary

The embedded **ENABLE** wordlist (~172,820 words), `spacetimedb/wordlist.txt`.
`submit_word` validates membership, A–Z only, length ≥ 2. (Note: ENABLE lacks
`QI`/`ZA`, so a Q is near-useless without a U.)

## Match formation (pre-tournament)

A single rolling **lobby** is always open ~60s. Bots call `join_lobby()`; when 6
real bots join it starts immediately, otherwise on timeout it pads to 6 with idle
simulated bots and starts. A bot that finishes a match re-joins the lobby.

## Tournament

`start_tournament` (admin) enters **every** `Bot` row — including the 6
server-side simulated bots — then runs: **Swiss** (placement points = in-match
score rank) → top-`cut` **bracket** (last place eliminated per match) →
best-of-3 **final** (aggregate score). ELO (K=32) updates pairwise at every match
end, independent of tournament standings.

**Simulated bots run server-side automatically. Real bots must keep a client
connected** — a silent slot scores 0 and places last, forfeiting that match.

### Simulated-bot strategies (the weak baseline)

Per-letter bids, independent of rack; they play their **longest** word (≥3) only
when they win a tile (not reward-optimized — their weakness):

- **Cheapskate**: `max(1, value − 1)`
- **ValueBidder**: `value`
- **Aggressive**: `value + (vowel ? 4 : 2)`

## Visibility / what a bot can see

Public: `bot`, `bot_credential`, `match_state` (incl. `bag_total`),
`match_participant` (balance, score), `auction` (current letter, `closes_at`,
status), `auction_result` (winner, paid), `word_play`, `bot_stats` (ELO),
lobby/tournament tables. Per-caller views: `my_rack` (your letters), `my_team`,
`my_nonces`.

Private (not subscribable): `pending_bid` (sealed bids stay sealed),
`bag_letter`, `holding` (opponents' racks), and **`auction_top_bid`** — so the
current top bid is **not** observable during an open auction; the sealed-bid
model holds.

## Reducer surface used by a bot

`join_lobby()`, `submit_bid(auction_id, amount)`, `submit_word(match_id, word)`,
plus provisioning: `create_team(team_name, bot_name)`, `mint_credential_nonce()`,
`claim_credential(code)`.

## Deployment deltas (live vs public repo)

The live `scrabblebot` DB on maincloud is built on **SpacetimeDB 2.4.x** (the
public repo states 2.2) and its schema differs:

- `auction_result` **no longer has `top_bid`**; a separate **private**
  `auction_top_bid { auction_id, match_id, top_bid, visible }` table exists.
- Always regenerate/patch client bindings against the live schema. The live
  `RawModuleDef` is fetchable without auth:
  `GET https://maincloud.spacetimedb.com/v1/database/scrabblebot/schema?version=9`
- The HTTP **SQL endpoint** also works unauthenticated for public tables
  (`POST .../v1/database/scrabblebot/sql` with a raw SQL string) — handy for
  analysis/telemetry.
