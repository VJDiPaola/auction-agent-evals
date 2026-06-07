---
name: "scrabblebot-tuning"
description: "Tune and operate Vince's ScrabbleBot tournament bot (TheEcho) using the offline eval harness and live telemetry."
---

# ScrabbleBot Tuning

Operate and improve **TheEcho**, Vince's bot for the ScrabbleBot tournament
(https://launchpad-scrabblebot.vercel.app). Use this skill to run the offline
eval harness, read live performance, change strategy parameters with evidence,
and keep the bot running.

## Where things live

- Bot project: `C:\Users\vince\Project_Codespaces\Scrab_bot_ccv\scrabblebot\bot-starter`
- Strategy + tunables: `src/strategy.ts` (the `PARAMS` object)
- Word engine: `src/dict.ts` · Orchestration: `src/index.ts`
- Eval harness: `src/eval.ts` · Live telemetry: `src/monitor.ts` · LLM layer: `src/llm.ts`
- Tokens (do not commit): `.token-TheEcho` (bot credential), `.token-owner-TheEcho` (team owner, to mint more credentials)
- Run logs: `bot.log`

## The game in one paragraph (why the params are shaped this way)

Not board Scrabble. Every second one letter from a 98-tile bag is sold in a
1-second sealed-bid **Vickrey** auction (winner pays 2nd-highest bid; a sole
bidder pays 1). You collect letters and play dictionary words anytime for
**reward = Σ(letter values) × length-multiplier** (≤3:1×, 4:1.5×, 5:2×, 6:2.5×,
**7+:3×**). Reward adds to both balance and score; **only score ranks you, and
money + unplayed letters are worth 0 at match end.** So: convert budget into the
highest-multiplier words, hold toward 7-letter plays, keep liquidity, and flush
the rack before the bag empties.

## Operate the bot

```bash
cd <bot-starter>
# Run (uses saved token), keep it alive for the whole tournament window:
BOT_NAME=TheEcho npx tsx src/index.ts            # foreground
# Background + log:
BOT_NAME=TheEcho npx tsx src/index.ts > bot.log 2>&1 &

# Watch activity:
grep -a -E "play '|joining|ended|override|Error|Rejection" bot.log | tail -30
```

The bot auto-joins lobbies, rejoins after each match, auto-reconnects on
disconnect, and has global crash guards (a dead process forfeits matches).

### Re-provision (only if the token is lost)
The team `TheEcho-hq` / bot `TheEcho` (id 29) already exist. To mint a new
credential, connect with `.token-owner-TheEcho`, call `mint_credential_nonce`,
read the code from the `my_nonces` view, then run the bot once with
`BOT_NONCE=<code>` to claim and persist a fresh `.token-TheEcho`.

## Live telemetry (real field)

```bash
npx tsx src/monitor.ts TheEcho 15
```
Prints the ELO leaderboard (real bots), our recent match placements/scores, and
a summary (avg place, avg score, win rate). This is ground truth — tune toward
**higher score / lower placement number / more wins** here.

## Offline eval harness (fast, rigorous)

The harness reimplements the exact Rust economics (`spacetimedb/src/lib.rs`),
including the real sim-bot strategies. It reports 95% confidence intervals so
changes are judged on signal, not noise.

```bash
# Measure the current default config in three fields:
npx tsx src/eval.ts eval 300 mirror   # 6 equal copies of us = strongest proxy for the real field
npx tsx src/eval.ts eval 300 tough    # 3 of us + aggressives
npx tsx src/eval.ts eval 300 pool     # weak built-in sims (sanity; we should ~100%)

# Head-to-head A vs B (3 v 3 in the SAME matches = low-variance, paired):
npx tsx src/eval.ts ab 400 A.json B.json   # omit a path to mean "default"

# Sweep one scalar param to find a good value:
npx tsx src/eval.ts sweep 200 bidFraction 0.15,0.22,0.3,0.4 mirror
```

Config files are JSON partials of `PARAMS`, e.g.
`{"bidFraction":0.3,"flushAt":18,"keystone7Bonus":12}`. `baseUtil` may be a
partial object (merged per-letter), e.g. `{"baseUtil":{"S":9,"E":6}}`.

**`mirror` is the key target**: it pits us against bots as good as us, so
beating the current default there (via `ab`) is the best offline signal that a
change is a real improvement. Always confirm a winner with `ab` before
deploying, then verify live with `monitor`.

## The tuning loop

1. `monitor` to see where we stand and how winners beat us (usually higher score).
2. Form a hypothesis (e.g. "bid more aggressively to win more letters").
3. Encode it as a config JSON; run `ab N default-vs-hypothesis` (use `mirror`-style 3v3).
4. Keep it only if the verdict is "significant" (CI excludes 0). Re-check `tough`/`pool` for regressions.
5. Edit `PARAMS` in `src/strategy.ts` to the winning values; `npx tsc --noEmit`; restart the bot.
6. Watch `monitor` over the next several live matches to confirm.

## PARAMS reference (current baseline in src/strategy.ts)

- `baseUtil{}` — per-letter desirability (S and Z/X/J high; U low; Q gated on holding a U).
- Vowel/consonant balance: `vowelLow/High`, `vowelBoost/Damp`, `conso*` — keep racks playable.
- `qNoUMult` (0.2), `dupDecay` (0.45) — kill dead Q's; diminishing returns on duplicates.
- `keystone7Bonus` (9), `keystoneGrowBonus` (3) — pay up for letters that complete/extend toward a 7-letter word (3× unlock).
- `bidFraction` (0.22), `minCap` (6) — per-letter spend cap as a share of balance.
- `contestMargin/contestMaxMult` — how far to chase the observed clearing price for wanted letters.
- `spendDownAt` (16), `spendDownFraction` (0.6) — late game, money is about to be worth 0, so bid harder.
- Cash-in: `playLenThreshold` (7), `flushAt` (14), `liquidityFloor` (12), `unbalancedRack` (11).

Levers most likely to raise score: `bidFraction` / `minCap` (acquire more
letters), `keystone7Bonus` (more 7-letter plays), `flushAt` (don't strand
letters), and `baseUtil` for S / high-value letters.

## Optional live LLM override (off by default)

High-stakes auctions (Q/Z/J/X or keystone letters) can get a deadline-bounded
LLM second opinion that overwrites the deterministic bid only if it returns in
time (`submit_bid` replaces prior bids; pure upside, deterministic fallback).
Enable by setting `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`, `LLM_DEADLINE_MS`
(OpenAI-compatible; Groq/Cerebras lead on latency). No keys ⇒ fully
deterministic.

## Gotchas (already handled — don't regress)

- Live module runs **SpacetimeDB 2.4.1**; the npm `spacetimedb` dep must match (not 2.2).
- The deployed schema moved `top_bid` out of `auction_result` into a separate
  `auction_top_bid` table — the `auction_result` binding has `topBid` removed.
  If bindings are regenerated, re-apply / re-verify against the live schema
  (`GET https://maincloud.spacetimedb.com/v1/database/scrabblebot/schema?version=9`).
- Reducer calls return promises that reject on server errors; always route them
  through `fireReducer` (catches sync + async) and keep the global
  `unhandledRejection`/`uncaughtException` guards.
- `Timestamp` rows expose `__timestamp_micros_since_unix_epoch__` (used for the
  auction-window deadline math).
