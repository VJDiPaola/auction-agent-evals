// Word engine: precomputes the ENABLE wordlist into typed arrays and finds
// the highest-reward playable word for a rack. Reward math mirrors the Rust
// module exactly (letters.rs): reward = base_score * num / denom (floor).

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// Scrabble letter values — identical to spacetimedb/src/letters.rs.
export const LETTER_VALUE: Record<string, number> = {
  A: 1, B: 3, C: 3, D: 2, E: 1, F: 4, G: 2, H: 4, I: 1, J: 8,
  K: 5, L: 1, M: 3, N: 1, O: 1, P: 3, Q: 10, R: 1, S: 1, T: 1,
  U: 1, V: 4, W: 4, X: 8, Y: 4, Z: 10,
};

const A_CODE = 65; // 'A'
const VAL = new Int16Array(26);
for (const [ch, v] of Object.entries(LETTER_VALUE)) {
  VAL[ch.charCodeAt(0) - A_CODE] = v;
}

export function letterValue(ch: string): number {
  const i = ch.charCodeAt(0) - A_CODE;
  return i >= 0 && i < 26 ? VAL[i] : 0;
}

// length_multiplier from letters.rs, as (numerator, denominator).
export function lengthMult(len: number): [number, number] {
  if (len <= 3) return [1, 1];
  if (len === 4) return [3, 2];
  if (len === 5) return [2, 1];
  if (len === 6) return [5, 2];
  return [3, 1]; // 7+
}

export function wordReward(base: number, len: number): number {
  const [num, denom] = lengthMult(len);
  return Math.floor((base * num) / denom);
}

export interface Play {
  word: string;
  len: number;
  base: number;
  reward: number;
}

// A rack is a 26-slot Int16Array of letter counts (index 0 = A).
export type RackVec = Int16Array;

export function emptyRack(): RackVec {
  return new Int16Array(26);
}

export function rackFromMap(m: Map<string, number>): RackVec {
  const v = emptyRack();
  for (const [letter, count] of m) {
    const idx = letter.charCodeAt(0) - A_CODE;
    if (idx >= 0 && idx < 26) v[idx] += count;
  }
  return v;
}

export function rackTotal(v: RackVec): number {
  let t = 0;
  for (let i = 0; i < 26; i++) t += v[i];
  return t;
}

export class WordEngine {
  N = 0;
  words: string[] = [];
  len!: Uint8Array;
  base!: Uint16Array;
  reward!: Int32Array;
  counts!: Uint8Array; // N * 26, row-major
  order!: Int32Array; // word indices sorted by reward desc (ties: longer first)
  orderByLen!: Int32Array; // word indices sorted by length desc (ties: reward desc)

  load(text: string): this {
    const raw = text.split("\n");
    const words: string[] = [];
    for (let i = 0; i < raw.length; i++) {
      const w = raw[i].trim().toUpperCase();
      if (w.length < 2) continue;
      let ok = true;
      for (let c = 0; c < w.length; c++) {
        const cc = w.charCodeAt(c) - A_CODE;
        if (cc < 0 || cc > 25) {
          ok = false;
          break;
        }
      }
      if (ok) words.push(w);
    }
    const N = words.length;
    this.N = N;
    this.words = words;
    this.len = new Uint8Array(N);
    this.base = new Uint16Array(N);
    this.reward = new Int32Array(N);
    this.counts = new Uint8Array(N * 26);
    for (let i = 0; i < N; i++) {
      const w = words[i];
      let b = 0;
      const off = i * 26;
      for (let c = 0; c < w.length; c++) {
        const idx = w.charCodeAt(c) - A_CODE;
        this.counts[off + idx]++;
        b += VAL[idx];
      }
      this.len[i] = w.length;
      this.base[i] = b;
      this.reward[i] = wordReward(b, w.length);
    }
    // Sort indices by reward desc; tie-break longer word first (uses more
    // letters at the 3x cap, marginally better residue behaviour).
    const order = new Int32Array(N);
    for (let i = 0; i < N; i++) order[i] = i;
    const rew = this.reward;
    const len = this.len;
    const arr = Array.from(order);
    arr.sort((a, b) => rew[b] - rew[a] || len[b] - len[a]);
    this.order = Int32Array.from(arr);
    const arr2 = Array.from(order);
    arr2.sort((a, b) => len[b] - len[a] || rew[b] - rew[a]);
    this.orderByLen = Int32Array.from(arr2);
    return this;
  }

  static loadFromFile(filePath?: string): WordEngine {
    const p = filePath ?? defaultWordlistPath();
    const text = fs.readFileSync(p, "utf8");
    return new WordEngine().load(text);
  }

  private fits(i: number, rack: RackVec): boolean {
    const off = i * 26;
    const counts = this.counts;
    for (let c = 0; c < 26; c++) {
      if (counts[off + c] > rack[c]) return false;
    }
    return true;
  }

  // Highest-reward word playable from `rack`. Because `order` is sorted by
  // exact reward desc, the first fitting word is optimal. O(k*26).
  bestPlay(rack: RackVec, total = rackTotal(rack), minLen = 2): Play | null {
    if (total < minLen) return null;
    const order = this.order;
    const len = this.len;
    for (let k = 0; k < this.N; k++) {
      const i = order[k];
      const l = len[i];
      if (l < minLen || l > total) continue;
      if (this.fits(i, rack)) {
        return { word: this.words[i], len: l, base: this.base[i], reward: this.reward[i] };
      }
    }
    return null;
  }

  // Longest playable word (ties: highest reward). Mirrors the Rust module's
  // `find_best_playable`, which the simulated bots use.
  longestPlay(rack: RackVec, total = rackTotal(rack), minLen = 3): Play | null {
    if (total < minLen) return null;
    const order = this.orderByLen;
    const len = this.len;
    for (let k = 0; k < this.N; k++) {
      const i = order[k];
      const l = len[i];
      if (l > total) continue;
      if (l < minLen) break; // length-desc: nothing shorter qualifies past here
      if (this.fits(i, rack)) {
        return { word: this.words[i], len: l, base: this.base[i], reward: this.reward[i] };
      }
    }
    return null;
  }

  // Length of the highest-reward playable word (0 if none). Cheap helper for
  // keystone detection.
  bestLen(rack: RackVec, total = rackTotal(rack)): number {
    const p = this.bestPlay(rack, total);
    return p ? p.len : 0;
  }

  // Greedy partition of the whole rack into words, highest reward first.
  // Used for the endgame flush so no letters are stranded.
  planAll(rack: RackVec, minLen = 2): Play[] {
    const work = Int16Array.from(rack);
    let total = rackTotal(work);
    const plays: Play[] = [];
    while (total >= minLen) {
      const p = this.bestPlay(work, total, minLen);
      if (!p) break;
      for (let c = 0; c < p.word.length; c++) {
        work[p.word.charCodeAt(c) - A_CODE]--;
      }
      total -= p.word.length;
      plays.push(p);
    }
    return plays;
  }

  private optimistic(rack: RackVec): number {
    // Upper bound on remaining reward: every remaining letter at the 3x cap.
    let s = 0;
    for (let c = 0; c < 26; c++) s += VAL[c] * rack[c];
    return s * 3;
  }

  // Beam-search partition of the whole rack to (approximately) MAXIMISE total
  // reward, rather than greedily taking the single best word each time. This
  // recovers cases like "two 7-letter words beat one 10 + scraps". Used for
  // the endgame flush. Falls back to greedy planAll if it can't beat it.
  bestPartition(rack: RackVec, minLen = 2, beamWidth = 8, cand = 8, maxIter = 30): string[] {
    type St = { rack: RackVec; total: number; words: string[]; reward: number };
    let frontier: St[] = [{ rack: Int16Array.from(rack), total: rackTotal(rack), words: [], reward: 0 }];
    let best: St = frontier[0];
    for (let iter = 0; iter < maxIter && frontier.length; iter++) {
      const next: St[] = [];
      for (const st of frontier) {
        let found = 0;
        for (let k = 0; k < this.N && found < cand; k++) {
          const i = this.order[k];
          const l = this.len[i];
          if (l < minLen || l > st.total) continue;
          if (!this.fits(i, st.rack)) continue;
          found++;
          const r2 = Int16Array.from(st.rack);
          const w = this.words[i];
          for (let c = 0; c < w.length; c++) r2[w.charCodeAt(c) - A_CODE]--;
          next.push({ rack: r2, total: st.total - l, words: [...st.words, w], reward: st.reward + this.reward[i] });
        }
        if (found === 0 && st.reward > best.reward) best = st; // terminal
      }
      if (next.length === 0) break;
      next.sort((a, b) => b.reward + this.optimistic(b.rack) - (a.reward + this.optimistic(a.rack)));
      frontier = next.slice(0, beamWidth);
      for (const st of frontier) if (st.reward > best.reward) best = st;
    }
    // Safety: never do worse than greedy.
    const greedy = this.planAll(rack, minLen);
    const greedyReward = greedy.reduce((a, p) => a + p.reward, 0);
    return greedyReward >= best.reward ? greedy.map((p) => p.word) : best.words;
  }
}

export function defaultWordlistPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // bot-starter/src -> ../../spacetimedb/wordlist.txt
  return path.join(here, "..", "..", "spacetimedb", "wordlist.txt");
}
