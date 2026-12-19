# TheEcho · Auction agent evaluations

**How much should a bot pay for a letter when it has one second to bid?**

I built a TypeScript simulator to test bidding strategies for TheEcho, our entry in the ScrabbleBot tournament. The bot buys letters and turns them into words. Bidding too little leaves it short of useful letters. Overpaying can drain its budget before the next auction.

[See the saved 1.8 vs. 1.6 result](bot-starter/evals/ab_confirm.txt) · [Read the simulator](bot-starter/src/eval.ts) · [See the bidding logic](bot-starter/src/strategy.ts)

## What changed the score

In **400 simulated matches**, raising the bid multiplier from **1.6 to 1.8** improved the average score by **8.28 points per bot per match**. The estimated 95% confidence interval for that difference was **6.37 to 10.19 points**.

| Bid multiplier | Mean score per bot | Share of matches with the top bot |
| --- | ---: | ---: |
| 1.6 | 66.6 | 39% |
| 1.8 | 74.8 | 61% |

**Why stop at 1.8?** I compared 2.0 against 1.8 using the same seed and 400 matches. The estimated gain was 1.23 points, with a 95% confidence interval from −0.79 to +3.25. That leaves open the possibility of a loss, so the bot uses 1.8.

These comparisons measure simulated play only. Tournament placement is unknown.

## Run the comparisons

Use Node.js and npm. The offline evaluation needs no API key, tournament account or running server.

```bash
git clone https://github.com/VJDiPaola/auction-agent-evals.git
cd auction-agent-evals/bot-starter
npm install
npx tsx src/eval.ts ab 400 cfg/scale18.json cfg/scale16.json
npx tsx src/eval.ts ab 400 cfg/scale20.json cfg/scale18.json
```

Both commands name the two configurations explicitly. The current [default strategy](bot-starter/src/strategy.ts) already uses 1.8, so comparing with an unnamed default can give a different answer from an earlier tuning run.

## How the experiment works

- **Hold the game constant.** Three bots use each strategy in the same six-player match. Both groups compete for the same sequence of letters.
- **Measure the difference.** The [evaluator](bot-starter/src/eval.ts) subtracts one group’s mean score from the other’s in each match. It uses those paired differences to estimate a confidence interval.
- **Check other explanations.** The [tuning log](docs/STRATEGY.md) compares bidding more aggressively with playing shorter words, saving letters and changing the endgame. [Other trials](bot-starter/evals/ab_results.txt) show settings with no clear advantage.

The auction uses second-price rules. The winning bot pays the runner-up’s bid. Increasing the maximum bid can secure more useful letters without paying that maximum every time.

### Try other experiments

Run these from `bot-starter`.

```bash
# Compare six copies of the current strategy
npx tsx src/eval.ts eval 300 mirror

# Sweep the multiplier against the simulator's default opponent pool
npx tsx src/eval.ts sweep 200 bidScale 1.2,1.4,1.6,1.8,2.0
```

## Inside the bot

| Source | Design choice |
| --- | --- |
| [Word engine](bot-starter/src/dict.ts) | Precompute letter counts in typed arrays and search the [word list](spacetimedb/wordlist.txt) for high-scoring plays. |
| [Strategy](bot-starter/src/strategy.ts) | Price each letter based on the rack, remaining funds and words it could complete. Decide when to play or hold. |
| [Live loop](bot-starter/src/index.ts) | Submit a deterministic bid within the one-second window. An [optional model call](bot-starter/src/llm.ts) can suggest a revision before the deadline. |
| [Experiments](bot-starter/cfg/) | Keep strategy changes in small JSON files and compare [saved results](bot-starter/evals/). |

## Tournament setup

The [competition notes](docs/COMPETITION.md) explain scoring and the original event. The live client targets the recorded SpacetimeDB 2.4.1 schema. The [bindings](bot-starter/src/module_bindings/) reflect differences between that deployment and upstream. See the [recorded schema](docs/live_schema.json) and [operating notes](docs/SKILL.md) before connecting to a compatible server.

The original live commands below depend on the tournament service. Use only your own authorized bot and keep the ignored `.token-<BOT_NAME>` file private.

```bash
# From bot-starter, with the matching bot credential
BOT_NAME=TheEcho npx tsx src/index.ts

# Watch the live scoreboard if the service is available
npx tsx src/monitor.ts TheEcho 15
```

[Original plan](docs/PLAN.md) · [Upstream ScrabbleBot project](https://github.com/clockworklabs/scrabblebot) (MIT)
