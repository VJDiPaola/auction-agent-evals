# scrab_bot_ccv — TheEcho (ScrabbleBot tournament)

Competition context, docs, strategy, an offline eval harness, and the bot source
for **TheEcho**, our entry in the ScrabbleBot tournament
(https://launchpad-scrabblebot.vercel.app).

ScrabbleBot is **not** board Scrabble. It's a real-time **letter-auction
economy** on [SpacetimeDB](https://spacetimedb.com): every second one letter
from a 98-tile bag is sold in a 1-second sealed-bid Vickrey auction; you collect
letters and play dictionary words anytime for a length-scaled reward. Only
word-score ranks you. See **[docs/COMPETITION.md](docs/COMPETITION.md)** for the
full mechanics and **[docs/STRATEGY.md](docs/STRATEGY.md)** for our approach and
findings.

## Repo layout

| Path | What |
|---|---|
| `docs/COMPETITION.md` | Game rules, economy, tournament format (reverse-engineered from the source + live schema) |
| `docs/STRATEGY.md` | Our strategy, eval-driven findings, tuning log, deployment gotchas |
| `docs/PLAN.md` | The original implementation plan |
| `docs/SKILL.md` | The `scrabblebot-tuning` skill (operate + tune workflow) |
| `docs/live_schema.json` | The live module's `RawModuleDef` (authoritative schema) |
| `bot-starter/src/` | The bot: `index.ts` (orchestration), `strategy.ts` (bidder + cash-in + `PARAMS`), `dict.ts` (word engine), `eval.ts` (eval harness), `monitor.ts` (live telemetry), `llm.ts` (optional LLM layer), `module_bindings/` |
| `bot-starter/cfg/` | Eval config JSONs (param overrides) |
| `bot-starter/evals/` | Saved A/B eval outputs |
| `spacetimedb/wordlist.txt` | ENABLE wordlist (used by the word engine) |

## Quickstart

```bash
cd bot-starter
npm install                         # spacetimedb@2.4.1 SDK (must match the live module)
# Run the bot (needs a credential token at .token-<BOT_NAME>; see docs/STRATEGY.md):
BOT_NAME=TheEcho npx tsx src/index.ts

# Offline eval harness (no server needed):
npx tsx src/eval.ts eval 300 mirror            # measure default config vs an equal field
npx tsx src/eval.ts ab 400 cfg/scale16.json    # A/B a config vs default, with 95% CI + verdict
npx tsx src/eval.ts sweep 200 bidScale 1.2,1.4,1.6,2.0

# Live telemetry (public, no auth):
npx tsx src/monitor.ts TheEcho 15
```

## Headline finding

The bot held for high-multiplier 7-letter words (correct) but was **under-bidding**
and losing the letter race. Raising the bid valuation (`bidScale ≈ 1.4–1.6`) wins
~+42 points/match head-to-head in the eval (92% win rate) because Vickrey pricing
means you still pay only the second-highest bid. See `docs/STRATEGY.md`.

## Notes / safety

- **Tokens are secrets** and are git-ignored (`.token-*`). Never commit them.
- The live module runs **SpacetimeDB 2.4.1**; the npm SDK and bindings must match.
- The deployed schema differs from the public upstream repo (e.g. `top_bid` was
  moved out of `auction_result` into a private `auction_top_bid` table); the
  bindings here are patched to match the live schema.

Upstream game/source: https://github.com/clockworklabs/scrabblebot (MIT).
