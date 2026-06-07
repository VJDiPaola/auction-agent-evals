// Eval harness: offline self-play that mirrors the Rust module economics
// (lib.rs) so we can measure and tune strategy configs rigorously and fast.
//
// Usage:
//   npx tsx src/eval.ts eval  [N] [scenario]          measure default config
//   npx tsx src/eval.ts ab    [N] [A.json] [B.json]   head-to-head, 3v3
//   npx tsx src/eval.ts sweep [N] [param] [v1,v2,..]  vary one scalar param
//
// scenarios: pool (default, real sim-bot pool) | tough | mirror
// Configs are JSON partials of PARAMS (e.g. {"bidFraction":0.3,"flushAt":18}).
// baseUtil may be given as a partial object and is merged per-letter.

import * as fs from "node:fs";
import { WordEngine, RackVec, emptyRack, rackTotal, letterValue, wordReward } from "./dict.js";
import { decideBid, decideCashIn, PARAMS, type Params, type PriceOracle } from "./strategy.js";

const DEFAULT_BAG: [string, number][] = [
  ["A", 9], ["B", 2], ["C", 2], ["D", 4], ["E", 12], ["F", 2], ["G", 3],
  ["H", 2], ["I", 9], ["J", 1], ["K", 1], ["L", 4], ["M", 2], ["N", 6],
  ["O", 8], ["P", 2], ["Q", 1], ["R", 6], ["S", 4], ["T", 6], ["U", 4],
  ["V", 2], ["W", 2], ["X", 1], ["Y", 2], ["Z", 1],
];
const VOWELS = new Set(["A", "E", "I", "O", "U"]);
const A = 65;

function mulberry32(seed: number) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let x = t;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

type SimStrat = "cheapskate" | "valuebidder" | "aggressive";

class Prices implements PriceOracle {
  private m = new Map<string, number>();
  update(l: string, paid: number) {
    const p = this.m.get(l);
    this.m.set(l, p === undefined ? paid : p + 0.3 * (paid - p));
  }
  expected(l: string): number {
    const v = this.m.get(l);
    return v === undefined ? letterValue(l) : v;
  }
}

interface Spec {
  kind: "mine" | SimStrat;
  params?: Params; // for "mine"
  tag?: string; // grouping label (e.g. "A"/"B")
}

interface Bot {
  idx: number;
  spec: Spec;
  balance: number;
  score: number;
  rack: RackVec;
  prices?: Prices;
  words: number;
  sevens: number;
}

function simBid(strat: SimStrat, letter: string, balance: number): number {
  if (balance <= 0) return 0;
  const v = letterValue(letter);
  const isVowel = VOWELS.has(letter);
  let bid: number;
  if (strat === "cheapskate") bid = Math.max(1, v - 1);
  else if (strat === "valuebidder") bid = v;
  else bid = v + (isVowel ? 4 : 2);
  return Math.max(0, Math.min(bid, balance));
}

function fits(rack: RackVec, word: string): boolean {
  const need = new Int16Array(26);
  for (let i = 0; i < word.length; i++) need[word.charCodeAt(i) - A]++;
  for (let c = 0; c < 26; c++) if (need[c] > rack[c]) return false;
  return true;
}

function playWord(bot: Bot, word: string) {
  let base = 0;
  for (let i = 0; i < word.length; i++) {
    bot.rack[word.charCodeAt(i) - A]--;
    base += letterValue(word[i]);
  }
  const reward = wordReward(base, word.length);
  bot.balance += reward;
  bot.score += reward;
  bot.words++;
  if (word.length >= 7) bot.sevens++;
}

function simWordPlay(engine: WordEngine, bot: Bot) {
  const p = engine.longestPlay(bot.rack, rackTotal(bot.rack), 3);
  if (p) playWord(bot, p.word);
}

function myCashIn(engine: WordEngine, bot: Bot, bagTotal: number) {
  for (let iter = 0; iter < 25; iter++) {
    const action = decideCashIn(engine, bot.rack, bagTotal, bot.balance, bot.spec.params ?? PARAMS);
    if (action.kind !== "play") break;
    let played = false;
    for (const w of action.words) {
      if (fits(bot.rack, w)) {
        playWord(bot, w);
        played = true;
      }
    }
    if (!played) break;
  }
}

function runMatch(engine: WordEngine, specs: Spec[], rng: () => number): Bot[] {
  const bots: Bot[] = specs.map((spec, idx) => ({
    idx,
    spec,
    balance: 100,
    score: 0,
    rack: emptyRack(),
    prices: spec.kind === "mine" ? new Prices() : undefined,
    words: 0,
    sevens: 0,
  }));

  const counts = new Int16Array(26);
  let bagTotal = 0;
  for (const [l, c] of DEFAULT_BAG) {
    counts[l.charCodeAt(0) - A] = c;
    bagTotal += c;
  }
  const draw = (): string | null => {
    if (bagTotal <= 0) return null;
    let r = Math.floor(rng() * bagTotal);
    for (let c = 0; c < 26; c++) {
      if (r < counts[c]) {
        counts[c]--;
        bagTotal--;
        return String.fromCharCode(A + c);
      }
      r -= counts[c];
    }
    return null;
  };

  let current = draw();
  let rounds = 0;
  while (current && rounds < 400) {
    rounds++;
    const letter = current;

    const order = bots.map((b) => b.idx);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const bids: { idx: number; amt: number; ord: number }[] = [];
    for (let o = 0; o < order.length; o++) {
      const b = bots[order[o]];
      const amt =
        b.spec.kind === "mine"
          ? decideBid(
              { letter, balance: b.balance, rack: b.rack, bagTotal, engine, prices: b.prices },
              b.spec.params ?? PARAMS,
            )
          : simBid(b.spec.kind, letter, b.balance);
      if (amt > 0) bids.push({ idx: b.idx, amt, ord: o });
    }
    bids.sort((x, y) => y.amt - x.amt || x.ord - y.ord);

    let paid = 0;
    let winnerIdx = -1;
    if (bids.length === 1) {
      winnerIdx = bids[0].idx;
      paid = Math.min(1, bids[0].amt);
    } else if (bids.length >= 2) {
      winnerIdx = bids[0].idx;
      paid = bids[1].amt;
    }

    if (winnerIdx >= 0) {
      const w = bots[winnerIdx];
      if (w.balance >= paid) {
        w.balance -= paid;
        w.rack[letter.charCodeAt(0) - A]++;
        if (w.spec.kind !== "mine") simWordPlay(engine, w);
      }
      for (const b of bots) if (b.prices) b.prices.update(letter, paid);
    } else {
      counts[letter.charCodeAt(0) - A]++;
      bagTotal++;
    }

    for (const b of bots) if (b.spec.kind === "mine") myCashIn(engine, b, bagTotal);
    current = draw();
  }
  for (const b of bots) if (b.spec.kind === "mine") myCashIn(engine, b, 0);
  return bots;
}

// ---------- Config loading ----------
function loadConfig(path?: string): Params {
  const base: Params = JSON.parse(JSON.stringify(PARAMS));
  if (!path) return base;
  const ov = JSON.parse(fs.readFileSync(path, "utf8"));
  for (const k of Object.keys(ov)) {
    if (k === "baseUtil") Object.assign(base.baseUtil, ov.baseUtil);
    else (base as any)[k] = ov[k];
  }
  return base;
}

function lineupSpecs(scenario: string, mineParams: Params): Spec[] {
  const mine: Spec = { kind: "mine", params: mineParams, tag: "ours" };
  if (scenario === "mirror")
    return [mine, mine, mine, mine, mine, mine].map((s) => ({ ...s }));
  if (scenario === "tough")
    return [mine, { ...mine }, { ...mine },
      { kind: "aggressive" }, { kind: "aggressive" }, { kind: "valuebidder" }];
  return [mine,
    { kind: "cheapskate" }, { kind: "valuebidder" }, { kind: "aggressive" },
    { kind: "valuebidder" }, { kind: "aggressive" }];
}

function stats(xs: number[]) {
  const n = xs.length;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const varc = xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, n - 1);
  const ci95 = 1.96 * Math.sqrt(varc / n);
  return { mean, ci95 };
}

// ---------- Modes ----------
function modeEval(engine: WordEngine, N: number, scenario: string, cfgPath?: string) {
  const params = loadConfig(cfgPath);
  const specs = lineupSpecs(scenario, params);
  const rng = mulberry32(12345);
  const myScores: number[] = [];
  const placements: number[] = [];
  let wins = 0, words = 0, sevens = 0;
  for (let m = 0; m < N; m++) {
    const bots = runMatch(engine, specs, rng);
    const s = bots.map((b) => b.score);
    const mine = s[0];
    myScores.push(mine);
    let place = 1;
    for (let i = 1; i < s.length; i++) if (s[i] > mine) place++;
    placements.push(place);
    if (place === 1) wins++;
    words += bots[0].words;
    sevens += bots[0].sevens;
  }
  const sc = stats(myScores);
  const pl = stats(placements);
  console.log(`eval  N=${N}  scenario=${scenario}  config=${cfgPath ?? "default"}`);
  console.log(`  score:     ${sc.mean.toFixed(1)} ± ${sc.ci95.toFixed(1)} (95% CI)`);
  console.log(`  placement: ${pl.mean.toFixed(2)} ± ${pl.ci95.toFixed(2)}  (1=best of 6)`);
  console.log(`  win rate:  ${((wins / N) * 100).toFixed(1)}%`);
  console.log(`  words/match: ${(words / N).toFixed(1)}   7+ words/match: ${(sevens / N).toFixed(2)}`);
}

function modeAB(engine: WordEngine, N: number, aPath?: string, bPath?: string) {
  const A_ = loadConfig(aPath);
  const B_ = loadConfig(bPath);
  // 3 vs 3 in the same matches => paired, low-variance comparison.
  const specs: Spec[] = [
    { kind: "mine", params: A_, tag: "A" }, { kind: "mine", params: B_, tag: "B" },
    { kind: "mine", params: A_, tag: "A" }, { kind: "mine", params: B_, tag: "B" },
    { kind: "mine", params: A_, tag: "A" }, { kind: "mine", params: B_, tag: "B" },
  ];
  const rng = mulberry32(777);
  const diffs: number[] = []; // per-match (avg A score - avg B score)
  let aWins = 0, bWins = 0;
  let aTot = 0, bTot = 0;
  for (let m = 0; m < N; m++) {
    const bots = runMatch(engine, specs, rng);
    const aScores = bots.filter((b) => b.spec.tag === "A").map((b) => b.score);
    const bScores = bots.filter((b) => b.spec.tag === "B").map((b) => b.score);
    const aAvg = aScores.reduce((x, y) => x + y, 0) / aScores.length;
    const bAvg = bScores.reduce((x, y) => x + y, 0) / bScores.length;
    diffs.push(aAvg - bAvg);
    aTot += aAvg; bTot += bAvg;
    // winner = config of the top-scoring bot
    const top = bots.slice().sort((x, y) => y.score - x.score)[0];
    if (top.spec.tag === "A") aWins++; else bWins++;
  }
  const d = stats(diffs);
  console.log(`A/B  N=${N}  A=${aPath ?? "default"}  B=${bPath ?? "default"}`);
  console.log(`  A avg score: ${(aTot / N).toFixed(1)}   B avg score: ${(bTot / N).toFixed(1)}`);
  console.log(`  A−B per match: ${d.mean.toFixed(2)} ± ${d.ci95.toFixed(2)} (95% CI)`);
  console.log(`  top-bot winner: A ${((aWins / N) * 100).toFixed(0)}%  vs  B ${((bWins / N) * 100).toFixed(0)}%`);
  const verdict = d.mean - d.ci95 > 0 ? "A better (significant)" : d.mean + d.ci95 < 0 ? "B better (significant)" : "no significant difference";
  console.log(`  verdict: ${verdict}`);
}

function modeSweep(engine: WordEngine, N: number, param: string, values: number[], scenario = "pool") {
  console.log(`sweep  N=${N}  param=${param}  scenario=${scenario}`);
  for (const v of values) {
    const params: Params = JSON.parse(JSON.stringify(PARAMS));
    (params as any)[param] = v;
    const specs = lineupSpecs(scenario, params);
    const rng = mulberry32(2024);
    const scores: number[] = [];
    let wins = 0;
    for (let m = 0; m < N; m++) {
      const bots = runMatch(engine, specs, rng);
      const s = bots.map((b) => b.score);
      scores.push(s[0]);
      let place = 1;
      for (let i = 1; i < s.length; i++) if (s[i] > s[0]) place++;
      if (place === 1) wins++;
    }
    const sc = stats(scores);
    console.log(`  ${param}=${v}\tscore ${sc.mean.toFixed(1)} ± ${sc.ci95.toFixed(1)}\twin ${((wins / N) * 100).toFixed(0)}%`);
  }
}

function main() {
  const engine = WordEngine.loadFromFile();
  const mode = process.argv[2] ?? "eval";
  if (mode === "eval") {
    modeEval(engine, Number(process.argv[3] ?? 200), process.argv[4] ?? "pool", process.argv[5]);
  } else if (mode === "ab") {
    modeAB(engine, Number(process.argv[3] ?? 200), process.argv[4], process.argv[5]);
  } else if (mode === "sweep") {
    const N = Number(process.argv[3] ?? 150);
    const param = process.argv[4];
    const values = (process.argv[5] ?? "").split(",").map(Number).filter((x) => !Number.isNaN(x));
    modeSweep(engine, N, param, values, process.argv[6] ?? "pool");
  } else {
    console.log("modes: eval | ab | sweep");
  }
}

main();
