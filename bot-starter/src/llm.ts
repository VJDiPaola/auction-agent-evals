// Provider-agnostic LLM layer (OpenAI-compatible Chat Completions).
//
// Works with any base URL that speaks the OpenAI format: Groq, Cerebras,
// Gemini (OpenAI-compat), OpenAI, Together, Fireworks, Anthropic compat, ...
// Configure via env:
//   LLM_BASE_URL  e.g. https://api.groq.com/openai/v1
//   LLM_MODEL     e.g. llama-3.1-8b-instant
//   LLM_API_KEY   provider key
//   LLM_DEADLINE_MS  hard wall-clock budget per live call (default 700)
//
// Absent config => disabled; the bot runs fully on the deterministic path.

const BASE_URL = process.env.LLM_BASE_URL;
const MODEL = process.env.LLM_MODEL;
const API_KEY = process.env.LLM_API_KEY;
export const LLM_DEADLINE_MS = Number(process.env.LLM_DEADLINE_MS ?? 700);

export function llmEnabled(): boolean {
  return Boolean(BASE_URL && MODEL && API_KEY);
}

// Static (cache-friendly) framing of the game so the per-call payload stays
// tiny. Kept stable across calls to benefit from provider prompt caching.
const SYSTEM = [
  "You are the bidding brain for a Scrabble-style LETTER AUCTION bot.",
  "Every second one letter is auctioned (1s sealed-bid Vickrey: highest bid wins, pays the 2nd-highest; a sole bidder pays 1).",
  "You collect letters in a rack and play dictionary words anytime for reward = (sum of Scrabble letter values) * length-multiplier (<=3:1x,4:1.5x,5:2x,6:2.5x,7+:3x).",
  "Reward adds to BOTH spendable balance and score. Only score ranks you; leftover money and unplayed letters are worth 0 at match end.",
  "High-value letters (Q,Z,J,X) inside a 7+ letter word are huge, but Q needs a U. Keystone letters that complete a 7-letter word unlock 3x on the whole word.",
  "Given the state and a deterministic baseline bid, return the integer amount to bid for THIS letter.",
  'Reply with ONLY compact JSON: {"bid": <integer 0..balance>}. No prose.',
].join(" ");

export interface LlmBidInput {
  letter: string;
  balance: number;
  bagTotal: number;
  rack: string; // e.g. "AEILNRST" (sorted, repeated)
  bestWordLen: number; // current best playable word length
  baseline: number; // deterministic bid suggestion
  observedPrice: number; // recent clearing price for this letter
}

// Returns an integer bid, or null on timeout/error/parse failure.
export async function callLlmBid(
  input: LlmBidInput,
  deadlineMs: number = LLM_DEADLINE_MS,
): Promise<number | null> {
  if (!llmEnabled()) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(50, deadlineMs));
  try {
    const user =
      `letter=${input.letter} balance=${input.balance} bagLeft=${input.bagTotal} ` +
      `rack=${input.rack || "(empty)"} bestWordLen=${input.bestWordLen} ` +
      `baselineBid=${input.baseline} recentPrice=${input.observedPrice}`;
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0,
        max_tokens: 24,
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: user },
        ],
      }),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    const content: string = data?.choices?.[0]?.message?.content ?? "";
    return parseBid(content, input.balance);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseBid(content: string, balance: number): number | null {
  if (!content) return null;
  let n: number | null = null;
  const m = content.match(/"bid"\s*:\s*(-?\d+)/);
  if (m) n = parseInt(m[1], 10);
  else {
    const m2 = content.match(/-?\d+/);
    if (m2) n = parseInt(m2[0], 10);
  }
  if (n === null || !Number.isFinite(n)) return null;
  return Math.max(0, Math.min(n, balance));
}
