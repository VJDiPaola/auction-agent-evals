// Strategy: deterministic bidding valuation + cash-in policy parameters.
//
// Economics recap (see plan): only word-score ranks you; money and leftover
// letters are worth 0 at match end. Reward = base * mult(len), 3x at 7+. So a
// high-value letter inside a long word is huge. Bid ~= true marginal value
// (Vickrey 2nd-price), pay up for keystone letters that unlock a 7, snag
// uncontested letters for ~1, and flush the rack before the bag empties.

import { LETTER_VALUE, WordEngine, RackVec, rackTotal } from "./dict.js";

const A_CODE = 65;
const VOWELS = new Set(["A", "E", "I", "O", "U"]);

// Tunable knobs — all live-adjustable.
export const PARAMS = {
  // Per-letter desirability (~ points we'd pay at most for one, before
  // context). Blends face value and combinatorial usefulness. S and the
  // high-value letters score high because they swing `base` hard in long
  // words; U is low; Q is gated separately on having a U.
  baseUtil: {
    A: 4, B: 5, C: 5, D: 4, E: 5, F: 5, G: 4, H: 5, I: 4, J: 7,
    K: 6, L: 4, M: 5, N: 4, O: 4, P: 5, Q: 4, R: 5, S: 8, T: 4,
    U: 3, V: 5, W: 5, X: 7, Y: 5, Z: 9,
  } as Record<string, number>,

  vowelLow: 0.33, // boost vowels when rack vowel-ratio below this
  vowelHigh: 0.5, // damp vowels when above this
  vowelBoost: 1.4,
  vowelDamp: 0.5,
  consoBoostWhenVowelHeavy: 1.3,
  consoDampWhenVowelStarved: 0.6,

  qNoUMult: 0.2, // Q is near-useless without a U
  dupDecay: 0.45, // diminishing returns per duplicate already held

  keystone7Bonus: 9, // acquiring this completes a NEW 7-letter word
  keystoneGrowBonus: 3, // ... or grows our best word length (>=5)
  keystoneMinRack: 4, // only run the (cheap) keystone probe past this size

  bidScale: 1.8, // global multiplier on truthful valuation (>1 = bid harder); tuned via A/B (peak ~1.8)

  bidFraction: 0.22, // per-letter cap as a fraction of balance (early/mid)
  minCap: 6, // always able to contest a letter if we hold the cash
  contestMargin: 1, // when we want a letter, outbid observed price by this
  contestMaxMult: 1.6, // ...but never above util * this

  // Endgame: bag near-empty -> money is about to be worthless; spend down.
  spendDownAt: 16, // bagTotal threshold to ramp aggressiveness
  spendDownFraction: 0.6,

  // Cash-in policy.
  playLenThreshold: 7, // auto-play any word this long or longer (3x cap)
  flushAt: 9, // start dumping the rack when bagTotal <= this (tuned via A/B)
  liquidityFloor: 12, // if balance below this, cash a word to refill
  unbalancedRack: 11, // if rack this big and no 7 available, play best now
  useBeam: true, // endgame flush uses beam-search partition (max total reward)
};

export type Params = typeof PARAMS;

function vowelCount(rack: RackVec): number {
  return (
    rack["A".charCodeAt(0) - A_CODE] +
    rack["E".charCodeAt(0) - A_CODE] +
    rack["I".charCodeAt(0) - A_CODE] +
    rack["O".charCodeAt(0) - A_CODE] +
    rack["U".charCodeAt(0) - A_CODE]
  );
}

export interface PriceOracle {
  // Expected second-highest bid (what we'd pay) for a letter, from history.
  expected(letter: string): number;
}

export interface BidContext {
  letter: string;
  balance: number;
  rack: RackVec;
  bagTotal: number;
  engine: WordEngine;
  prices?: PriceOracle;
}

// Core deterministic valuation -> integer bid (0 to skip).
export function decideBid(ctx: BidContext, P: Params = PARAMS): number {
  const { letter, balance, rack, bagTotal, engine } = ctx;
  if (balance <= 0) return 0;
  const idx = letter.charCodeAt(0) - A_CODE;
  if (idx < 0 || idx > 25) return 0;

  const face = LETTER_VALUE[letter] ?? 1;
  const have = rack[idx];
  const total = rackTotal(rack);
  const vc = vowelCount(rack);
  const vowelRatio = total > 0 ? vc / total : 0.3;
  const isVowel = VOWELS.has(letter);

  let util = P.baseUtil[letter] ?? face;

  // Vowel / consonant balance.
  if (isVowel) {
    if (vowelRatio < P.vowelLow) util *= P.vowelBoost;
    else if (vowelRatio > P.vowelHigh) util *= P.vowelDamp;
  } else {
    if (vowelRatio > P.vowelHigh) util *= P.consoBoostWhenVowelHeavy;
    else if (vowelRatio < P.vowelLow - 0.08) util *= P.consoDampWhenVowelStarved;
  }

  // Q needs a U to be worth anything.
  if (letter === "Q" && rack["U".charCodeAt(0) - A_CODE] === 0) {
    util *= P.qNoUMult;
  }

  // Diminishing returns on letters we already hold a lot of.
  util *= 1 / (1 + P.dupDecay * have);

  // Keystone: does this letter unlock a longer (ideally 7+) best word?
  if (total >= P.keystoneMinRack) {
    const curLen = engine.bestLen(rack, total);
    if (curLen < 7) {
      rack[idx]++;
      const newLen = engine.bestLen(rack, total + 1);
      rack[idx]--;
      if (newLen >= 7) util += P.keystone7Bonus;
      else if (newLen > curLen && newLen >= 5) util += P.keystoneGrowBonus;
    }
  }

  // Translate desirability into a bid. Vickrey => truthful is the baseline;
  // lift toward the observed clearing price when we genuinely want it.
  let bid = util * P.bidScale;
  if (ctx.prices) {
    const obs = ctx.prices.expected(letter);
    if (obs + P.contestMargin > bid && util >= 4) {
      bid = Math.min(obs + P.contestMargin, util * P.contestMaxMult);
    }
  }

  // Budget pacing.
  const endgame = bagTotal <= P.spendDownAt;
  const frac = endgame ? P.spendDownFraction : P.bidFraction;
  const cap = Math.min(balance, Math.max(P.minCap, Math.floor(balance * frac)));
  bid = Math.min(bid, cap);

  // Floor: snag plausibly-useful letters uncontested for ~1.
  let floor = 0;
  if (util >= 1.5) floor = 1;
  bid = Math.max(bid, floor);

  bid = Math.min(Math.round(bid), balance);
  return Math.max(0, bid);
}

// High-stakes auctions worth an LLM second opinion: rare high-value letters,
// or a letter that would complete a 7-letter word from the current rack.
export function isHighStakes(ctx: BidContext, P: Params = PARAMS): boolean {
  if (["Q", "Z", "J", "X"].includes(ctx.letter)) return true;
  const total = rackTotal(ctx.rack);
  if (total < P.keystoneMinRack) return false;
  const idx = ctx.letter.charCodeAt(0) - A_CODE;
  const curLen = ctx.engine.bestLen(ctx.rack, total);
  if (curLen >= 7) return false;
  ctx.rack[idx]++;
  const newLen = ctx.engine.bestLen(ctx.rack, total + 1);
  ctx.rack[idx]--;
  return newLen >= 7;
}

// ---------- Cash-in policy ----------

export type CashAction =
  | { kind: "none" }
  | { kind: "play"; words: string[] };

// Decide which word(s) to play from the current rack. Returns a list so the
// endgame flush can dump everything in one pass.
export function decideCashIn(
  engine: WordEngine,
  rack: RackVec,
  bagTotal: number,
  balance: number,
  P: Params = PARAMS,
): CashAction {
  const total = rackTotal(rack);
  if (total < 2) return { kind: "none" };

  // Endgame flush: convert the whole rack before the bag empties.
  if (bagTotal <= P.flushAt) {
    const words = P.useBeam ? engine.bestPartition(rack, 2) : engine.planAll(rack, 2).map((p) => p.word);
    return words.length ? { kind: "play", words } : { kind: "none" };
  }

  const best = engine.bestPlay(rack, total);
  if (!best) return { kind: "none" };

  // Always cash a 7+ (we're at the 3x cap; refills balance, keeps building).
  if (best.len >= P.playLenThreshold) return { kind: "play", words: [best.word] };

  // Low on cash -> take the best word now to stay solvent for bidding.
  if (balance < P.liquidityFloor) return { kind: "play", words: [best.word] };

  // Rack is big but stuck below 7 -> cash the best word to reset.
  if (total >= P.unbalancedRack) return { kind: "play", words: [best.word] };

  // Otherwise hold: keep bidding toward a 7-letter word.
  return { kind: "none" };
}
