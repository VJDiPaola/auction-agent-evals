# TheEcho — Strategy & Tuning Log

## Architecture

Deterministic hot path, with an optional (off by default) LLM layer.

- **Word engine** (`dict.ts`): the ENABLE list precomputed into typed arrays
  (per-word length, base score, 26-letter count vector). `bestPlay(rack)` returns
  the **max-reward** playable word (words pre-sorted by exact reward, so the first
  fit is optimal — ~1ms). `longestPlay` mirrors the sim bots. `bestPartition`
  beam-searches the whole rack into a max-total-reward set of words for the
  endgame flush (never worse than greedy).
- **Bidder** (`strategy.ts::decideBid`): a marginal-value model. Per-letter
  desirability (`baseUtil`, S and high-value letters rated high; U low; Q gated on
  holding a U) × vowel/consonant balance × diminishing returns on duplicates,
  plus a **keystone bonus** when a letter would complete a new 7-letter word.
  Bid ≈ truthful value × `bidScale`, lifted toward the observed clearing price for
  letters we really want, capped by a balance fraction, floored at 1 to snag
  uncontested letters. All knobs live in the `PARAMS` object.
- **Cash-in** (`strategy.ts::decideCashIn`): play any 7+ word on sight (3× cap,
  refills balance); otherwise hold toward a 7 unless low on liquidity, the rack is
  oversized, or it's the endgame; **flush** the whole rack (beam partition) once
  `bag_total ≤ flushAt` so nothing is stranded.
- **Orchestration** (`index.ts`): on each auction, compute and submit the
  deterministic bid immediately (never miss the 1s window; earliest submit wins
  ties); optionally race a deadline-bounded LLM override on high-stakes auctions
  (Q/Z/J/X or keystones) and overwrite if it returns in time. Cash-in fires on
  rack changes and on `bag_total` drops (endgame). Auto-join lobby, rejoin after
  matches, auto-reconnect.
- **Optional LLM layer** (`llm.ts`): provider-agnostic OpenAI-compatible client.
  Disabled unless `LLM_BASE_URL`/`LLM_MODEL`/`LLM_API_KEY` are set. Groq/Cerebras
  lead on the sub-0.8s latency needed; deterministic bid is always the fallback.

## Eval harness (`eval.ts`)

Reimplements the exact Rust economics (Vickrey resolution, scoring, sim-bot
strategies, sim longest-word play) and reports **95% confidence intervals**.

- `eval N [pool|tough|mirror] [cfg.json]` — measure a config. `mirror` (6 equal
  copies of us) is the strongest proxy for a competitive field.
- `ab N A.json B.json` — **head-to-head, 3 vs 3 in the same matches** (paired,
  low-variance) with a significance verdict. The primary decision tool.
- `sweep N param v1,v2,… [scenario]` — scan a scalar knob.

Configs are JSON partials of `PARAMS` (e.g. `{"bidScale":1.5,"flushAt":9}`;
`baseUtil` may be a per-letter partial). Saved runs are in `bot-starter/evals/`.

## Diagnosis (from live data via the SQL endpoint)

Comparing word-play across bots showed we had the **best 7+ rate (40%)** but the
**fewest plays/match (2.9 vs winners' ~4)** and scored ~46 vs winners' ~73. We
were **losing the letter race** — converting ~13 letters/match vs winners' ~18.

## Tuning results (A/B vs the default, N≈300–400)

| change | result | verdict |
|---|---|---|
| `bidFraction` ↑ (cap), `minCap` ↑ | ~flat | no effect — the cap rarely binds; actual bids come from valuation |
| `keystone7Bonus` ↑ | +2.4 ± 2.8 | not significant |
| beam endgame partition vs greedy | flat | kept on (free), but not the lever |
| **cash more often** (play 5+/4+) | **−25 to −37** | **much worse** — for fixed letters, the 3× hold beats volume |
| pure-hold / hold-more | flat | the hold branches rarely fire |
| `flushAt` 14→9 (dump later) | **+2.7 ± 2.7** | small significant win |
| `flushAt` 14→20 (dump earlier) | −3.1 | worse (confirms direction) |
| **`bidScale` 1.3 / 1.6 / 2.0** | **+41.9 / +43.0 / +27.0** | **decisive** — bid harder; 1.4–1.6 optimal, 2.0 overshoots |

**Conclusion:** the cash policy (hold for 7s) was already right; the gap was
**under-bidding**. Raising the valuation wins the letter race; Vickrey means we
still pay only the second price, so winning more letters is cheap.

Finding the peak (head-to-head, N=400): 1.6 beats 1.4/1.5; 1.7 beats 1.6 (+7.8);
1.8 beats 1.6 (+8.3); 2.0 vs 1.8 is flat (+1.6, ns); and vs the passive `default`,
2.0 overshoots (+27 vs 1.6's +43). All-aggressive mirror stays healthy at both 1.6
(72.7) and 1.8 (72.1) — no balance collapse.

**Deployed config: `bidScale = 1.8`, `flushAt = 9`.** It's the top of the curve:
strong vs a passive field, beats lower-aggression variants head-to-head, and
robust if the whole field turns aggressive. Confirm live via `monitor.ts` and dial
back toward ~1.6 only if the real field proves far more aggressive than modeled.

## Deployment gotchas (already handled)

- **SDK/schema version**: live module is SpacetimeDB **2.4.1**; npm `spacetimedb`
  and bindings must match. The `auction_result` binding has `top_bid` removed to
  match the live schema (see COMPETITION.md "Deployment deltas").
- **Crash safety**: reducer calls return promises that reject on server errors
  ("Auction window expired", "Insufficient balance"); route them through
  `fireReducer` (catches sync + async) and keep the global
  `unhandledRejection`/`uncaughtException` guards. A dead process forfeits matches.
- **Reconnect must never exit**: after a reconnect (or while the server is
  recovering) the snapshot can arrive incomplete and the credential won't resolve
  immediately — **retry, never `process.exit`**. (An early version exited here and
  forfeited; fixed.)
- **Timestamps**: rows expose `__timestamp_micros_since_unix_epoch__` (used for
  the auction-window deadline math).

## Provisioning (no browser/login needed)

Team `TheEcho-hq` / bot `TheEcho` already exist. To mint a fresh credential:
connect anonymously with the owner token, call `create_team` (once) /
`mint_credential_nonce`, read the code from the `my_nonces` view, then run the bot
once with `BOT_NONCE=<code>` to claim and persist `.token-TheEcho`. Tokens are
secrets — never commit them.
