# Plan: Win the ScrabbleBot Tournament

## Context

Goal: win the ScrabbleBot tournament starting **9 AM Sunday (2026-06-07)**; runway ~1 day. User decisions: ship a strong bot fast and tune live; run on this Windows machine (kept on) during the tournament hour; build account/token from scratch. On architecture, the user wants a **hybrid**: deterministic hot-path bot **plus** a live LLM that gets ~0.8s to act with a **deterministic fallback**, and wants to pick the live model on **measured latency/performance** (not committed to Anthropic), with live LLM calls **gated to high-stakes auctions only**.

**The game is NOT board Scrabble.** It's a real-time letter-auction economy on SpacetimeDB (Rust module). Confirmed from source (`clockworklabs/scrabblebot`):

- 6 bots/match. Each starts `balance = 100`, `score = 0`.
- Every **1 second** one letter is drawn from a shared **98-tile** standard Scrabble bag (no blanks) and sold in a **1-second sealed-bid Vickrey auction**. Highest bid wins; **winner pays the 2nd-highest bid** (ties → earliest submission). A **sole bidder pays only `1`**. Bids must be `≤ balance`; money paid is burned; unbid letters return to the bag.
- **`submit_bid` REPLACES** any prior bid by the same bot on that auction (deletes existing, inserts new) — this is what makes the hybrid safe: submit deterministic instantly, then overwrite if the LLM returns in time.
- Won letters go to a **private rack** (`my_rack` view). **`submit_word` anytime** (ENABLE wordlist ~173k words; ≥2 letters; letters consumed; same word replayable; no board).
- **Reward = Σ(letter values) × length multiplier** (≤3→1.0×, 4→1.5×, 5→2.0×, 6→2.5×, **7+→3.0×**, integer division), added to **both `balance` and `score`**.
- Match ends when bag empties (`Match.bag_total` **public** → endgame predictable). **Money and unplayed letters are worth 0 at end — only played-word score ranks you.**
- Tournament auto-enters **every** `Bot` (incl. 6 server-side sim bots: Cheapo/Snippet=Cheapskate, Valor/Hagrid=ValueBidder, Brutus/Maverick=Aggressive). Swiss (placement points = in-match rank) → top-`cut` bracket (last eliminated per match) → best-of-3 final. **Sim bots play server-side automatically; real bots forfeit any match where their client isn't connected.**

### Strategic conclusions
1. **Only word-score matters.** Convert budget + word income into max word-score; don't hoard money/letters.
2. **Multiplier is the lever** (3× at 7+). Bias long, keep liquidity (words refund balance), **flush everything before bag empties**.
3. **Cheap wide net.** Sole-bidder cost is 1, no rack-size limit → a `1` floor on usable letters is near-free; even junk recovers ≥1× when dumped.
4. **Vickrey ⇒ bid ≈ true marginal value**, scaled by budget/pace; pay up for *keystone* letters that unlock a 6→7 jump.
5. **Public `AuctionResult`** reveals each round's `top_bid`/`paid` → model the field live and adapt.

## Architecture: deterministic core + optional LLM layer (no downside)

**Hot path is always deterministic and instant.** The LLM only ever *improves* a bid we've already locked in.

- **t≈0ms:** compute deterministic bid → **submit immediately** (guarantees a bid; wins ties via early submission).
- **In parallel (gated):** for **high-stakes auctions only** — rare high-value letters (Q/Z/J/X) and **keystone** letters that would complete a new 7-letter word from the current rack — fire one LLM call with a hard **~0.7s deadline** (headroom for the submit round-trip). If it returns a valid integer bid in time → **resubmit to overwrite**. If late/error/rate-limited → the deterministic bid stands. Pure upside.
- **Periodic async strategy profile:** every few seconds / once per match, an **off-hot-path** LLM call digests opponent `top_bid`/`paid` history and writes a cached profile (per-letter target prices, aggressiveness, hold thresholds) the deterministic bidder reads instantly — the offline strategist running live with zero hot-path latency.
- **No API key ⇒ deterministic-only**, fully functional. The LLM layer is additive.

### Live model selection — provider-agnostic, benchmark-then-commit
What matters is **total latency to finish a ~10–30-token JSON response** within 0.8s, not TTFT alone.
- Build the LLM client against the **OpenAI-compatible Chat Completions** interface (base URL + model + API key from env). Groq, Cerebras, Gemini, OpenAI, Together, Fireworks all speak it; Anthropic via its OpenAI-compat endpoint or native SDK.
- **Candidate shortlist + rationale (mid-2026 data):** Groq (LPU, ~<100ms TTFT, ~150–300ms total on small Llama, cheapest) and Cerebras (ultra-high throughput, smart 70B at low total latency) are the strongest fits; Gemini 2.5 Flash-Lite (cheap, low latency) and Claude Haiku 4.5 (best consistency but ~0.7–0.9s total, borderline) as alternates.
- **Benchmark harness** (`bench/` script): time each configured provider/model on the *real* bid prompt — record TTFT, total latency, p95, and the suggested bid — and choose empirically before the tournament. Default to whichever wins the latency/quality trade; deterministic fallback covers the rest.

## Setup (from scratch)
1. Reuse the cloned repo at `scrabblebot/` (already cloned). Get `bot-starter/src/module_bindings` either via `spacetime generate` (needs `spacetime` CLI, not yet installed) **or** by copying the web app's `src/module_bindings/` (same module) — avoids the CLI.
2. **Token:** `spacetime login` → link identity at `/account` (`connect_id`) → create team `/team/new` → **Generate token** on `/team`. *Fallback:* `create_team` resolves to the anon browser identity when unlinked, so a team can be made browser-only.
3. `cd bot-starter && npm install`. First run: `BOT_NAME=<ours> BOT_TOKEN=<token> npm start` (token persists to `.token-<BOT_NAME>`).
4. Live LLM config (optional, set when chosen): `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`, `LLM_DEADLINE_MS` (~700). Absent ⇒ deterministic-only.

## Implementation
Fork the TS starter; main work in `bot-starter/src/strategy.ts` + upgrades to `bot-starter/src/index.ts`, plus two new modules.

### A. Word engine (`strategy.ts` + precompute module)
- Precompute per word: 26-slot count vector, `length`, `base_score` (Σ letter values) from `spacetimedb/wordlist.txt`.
- `bestPlay(rack)` → word maximizing **reward = base_score × mult(len)** (not merely longest); prune by length vs rack total and running best. Return best-per-length-tier to drive cash-in.

### B. Cash-in policy (`index.ts`, replacing naive `my_rack` handler)
Per match, using public `Match.bag_total`: play 7+ words immediately (then re-evaluate, chain-play); else if endgame **or** balance below liquidity floor → play highest-reward word now; else hold and keep bidding toward a 7 (play a 5–6 only if rack is large/unbalanced). **Endgame flush:** near bag-empty, repeatedly play best words until no ≥2-letter word remains.

### C. Deterministic bidder (`strategy.ts` `decideBid`)
Marginal-value, budget/pace-aware: letter desirability tuned for word-formation (vowels + S/R/T/L/N high; D/G mid; rares low unless pairable); vowel/consonant balance; diminishing returns on dups; **keystone bonus** (rack+L makes a new 7, via the word engine); `1` floor on usable letters; cap as fraction of `balance` scaled by remaining bag; read cached strategy profile if present; never exceed `balance`.

### D. LLM layer (new `llm.ts`)
- `callLlmBid(ctx, deadlineMs)` — OpenAI-compatible request, tiny structured output (JSON `{bid:int}`), prompt-cached static rules; AbortController on deadline; returns `null` on timeout/error. Invoked only for high-stakes auctions.
- `refreshStrategyProfile()` — periodic async call producing the cached profile from public auction history.
- Provider/model from env; safe no-op when unconfigured.

### E. Robustness (`index.ts`)
Keep auto-join/rejoin loop; add auto-reconnect on disconnect; wrap all submissions so one error can't crash the loop.

## Testing & tuning
1. **LLM benchmark harness** (`bench/`): measure each candidate provider/model on the real bid prompt (TTFT/total/p95 + suggested bid); pick the live model on metrics.
2. **Smoke test live:** bot joins lobbies, wins letters, plays words, appears on `/leaderboard` and `/matches/:id`; verify deterministic-only and LLM-on paths both run.
3. **Tune** bid multipliers, liquidity floor, endgame threshold, hold-for-7 aggressiveness, high-stakes gating, and LLM deadline from real match outcomes (our `score`/placement/ELO vs the field) before 9 AM.
4. **(Optional) local self-play simulator** reimplementing Vickrey resolution + scoring from `lib.rs` for fast offline A/B if time allows.

## Critical files
- Modify: `bot-starter/src/strategy.ts` (word engine API + deterministic bidder), `bot-starter/src/index.ts` (instant-submit + LLM override race + resubmit-overwrite, cash-in policy, endgame timing, reconnect).
- Add: dictionary precompute module; `bot-starter/src/llm.ts` (provider-agnostic client + strategy profile); `bench/` latency harness.
- Reference (read-only, rules already extracted): `spacetimedb/src/lib.rs` (`submit_bid` replace semantics, `auction_tick`, `play_word`, `decide_bid`, `start_tournament`), `spacetimedb/src/letters.rs`, `spacetimedb/src/dictionary.rs`, `spacetimedb/wordlist.txt`.

## Verification (end-to-end)
- `npm start` connects, logs `acting as bot '<ours>'`.
- Deterministic-only run: wins letters, plays multi-letter words, **scores**, rack empty by match end (no stranded letters).
- LLM-on run: high-stakes auctions show an override resubmit when the call beats the deadline, and clean fallback (deterministic bid stands) when it doesn't — **never a missed auction**.
- Over several live matches our score/placement/ELO beat the sim bots and trend competitively vs real bots.
- Before 9 AM Sunday: bot running, connected, stable across a reconnect, auto-rejoins lobbies; during the tournament it's entered and actively bidding/playing each round.

## Uptime
Run locally during the tournament hour; keep the machine awake/online (disable sleep). Process auto-rejoins lobbies and auto-reconnects; restart if it ever exits.
```
Sources for latency data:
- https://www.kunalganglani.com/blog/llm-api-latency-benchmarks-2026
- https://artificialanalysis.ai/leaderboards/models
- https://www.gmicloud.ai/en/blog/fastest-llm-platform-compare
```
