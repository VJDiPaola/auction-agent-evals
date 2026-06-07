// ScrabbleBot bot — auction economy player.
//
// First run (claim a credential / token):
//   BOT_TOKEN=<token from /team> BOT_NAME=ours npm start
//   or BOT_NONCE=<code> BOT_NAME=ours npm start
//   The token is persisted to .token-<BOT_NAME> for subsequent runs.
//
// Architecture (see plan):
//  - Deterministic hot path: on each auction, compute a bid and submit it
//    IMMEDIATELY (never miss the 1s window; earliest submit wins ties).
//  - Optional LLM override: for high-stakes auctions only, race a deadline-
//    bounded LLM call; if it returns in time, resubmit (submit_bid replaces
//    the prior bid). Falls back to the deterministic bid otherwise.
//  - Cash-in: play 7+ words on sight; hold toward 7s; flush the rack before
//    the bag empties so no letters are stranded.

import {
  DbConnection,
  type EventContext,
  type ErrorContext,
} from "./module_bindings/index.js";
import { Identity } from "spacetimedb";
import * as fs from "node:fs";
import * as path from "node:path";
import { WordEngine, RackVec, emptyRack, rackTotal, LETTER_VALUE } from "./dict.js";
import { decideBid, decideCashIn, isHighStakes, PARAMS, type PriceOracle } from "./strategy.js";
import { callLlmBid, llmEnabled, LLM_DEADLINE_MS } from "./llm.js";

const HOST = process.env.STDB_HOST ?? "https://maincloud.spacetimedb.com";
const DB_NAME = process.env.STDB_DB ?? "scrabblebot";
const BOT_NAME = process.env.BOT_NAME ?? "bot";
const BOT_TOKEN = process.env.BOT_TOKEN; // optional explicit token
const BOT_NONCE = process.env.BOT_NONCE; // only used on first run
const TOKEN_PATH = path.join(process.cwd(), `.token-${BOT_NAME}`);
const SUBMIT_MARGIN_MS = 180; // leave room to land the bid before close

function log(...a: unknown[]) {
  console.log(`[${BOT_NAME}]`, ...a);
}

function loadToken(): string | undefined {
  if (BOT_TOKEN) return BOT_TOKEN;
  try {
    return fs.readFileSync(TOKEN_PATH, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}
function saveToken(tok: string) {
  try {
    fs.writeFileSync(TOKEN_PATH, tok);
  } catch {}
}

// ---------- Word engine ----------
const engine = WordEngine.loadFromFile();
log(`loaded ${engine.N} words`);

// ---------- Observed-price oracle (EWMA of Vickrey clearing price) ----------
class Prices implements PriceOracle {
  private ewma = new Map<string, number>();
  private alpha = 0.3;
  update(letter: string, paid: number) {
    const prev = this.ewma.get(letter);
    this.ewma.set(letter, prev === undefined ? paid : prev + this.alpha * (paid - prev));
  }
  expected(letter: string): number {
    const v = this.ewma.get(letter);
    return v === undefined ? (LETTER_VALUE[letter] ?? 1) : v;
  }
}
const prices = new Prices();

// ---------- Runtime state ----------
let myIdentity: Identity | null = null;
let myBotId: bigint | null = null;
let bootstrapped = false; // have we joined-lobby/bid since the last (re)connect
let claimed = false; // have we attempted the one-time nonce claim
let credRetry: ReturnType<typeof setInterval> | null = null;
const detSubmitted = new Set<string>(); // auctionId -> deterministic bid placed
const lastCashInAt = new Map<string, number>(); // matchId -> ts
const CASHIN_DEBOUNCE_MS = 120;

function tsToMs(ts: any): number {
  try {
    if (ts == null) return Date.now() + 900;
    if (typeof ts.__timestamp_micros_since_unix_epoch__ === "bigint")
      return Number(ts.__timestamp_micros_since_unix_epoch__ / 1000n);
    if (typeof ts.toDate === "function") return ts.toDate().getTime();
    if (typeof ts.microsSinceUnixEpoch === "bigint")
      return Number(ts.microsSinceUnixEpoch / 1000n);
    if (typeof ts === "bigint") return Number(ts / 1000n);
  } catch {}
  return Date.now() + 900;
}

function resolveMyBotId(conn: DbConnection): bigint | null {
  if (!myIdentity) return null;
  const cred = conn.db.bot_credential.identity.find(myIdentity);
  return cred ? cred.botId : null;
}

function rackVecForMatch(conn: DbConnection, matchId: bigint): RackVec {
  const v = emptyRack();
  for (const h of conn.db.my_rack.iter()) {
    if (h.matchId !== matchId) continue;
    const idx = h.letter.charCodeAt(0) - 65;
    if (idx >= 0 && idx < 26) v[idx] += h.count;
  }
  return v;
}

function participantForMatch(
  conn: DbConnection,
  matchId: bigint,
): { balance: number; score: number } | null {
  if (myBotId === null) return null;
  for (const p of conn.db.match_participant.iter()) {
    if (p.matchId !== matchId || p.botId !== myBotId) continue;
    return { balance: Number(p.balance), score: Number(p.score) };
  }
  return null;
}

function bagTotalFor(conn: DbConnection, matchId: bigint): number {
  const m = conn.db.match_state.id.find(matchId);
  return m ? Number(m.bagTotal) : 50;
}

function rackString(rack: RackVec): string {
  let s = "";
  for (let i = 0; i < 26; i++) for (let k = 0; k < rack[i]; k++) s += String.fromCharCode(65 + i);
  return s;
}

// Swallow both synchronous throws and async promise rejections from reducer
// calls. The SDK rejects the returned promise on server-side errors
// (e.g. "Auction window expired", "Insufficient balance"); an unhandled
// rejection would crash the process — fatal mid-tournament.
function fireReducer(fn: () => unknown) {
  try {
    const p = fn() as any;
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {
    /* harmless */
  }
}

function submitBidSafe(conn: DbConnection, auctionId: bigint, amount: number) {
  if (amount <= 0) return;
  fireReducer(() => conn.reducers.submitBid({ auctionId, amount: BigInt(Math.floor(amount)) }));
}

function submitWordSafe(conn: DbConnection, matchId: bigint, word: string) {
  fireReducer(() => conn.reducers.submitWord({ matchId, word }));
}

// ---------- Auction handling ----------
function handleAuction(conn: DbConnection, a: { id: bigint; matchId: bigint; letter: string; status: any; closesAt?: any }) {
  if (myBotId === null) return;
  if (a.status?.tag !== "Open") return;
  const matchId = a.matchId;
  const part = participantForMatch(conn, matchId);
  if (!part) return; // not our match

  const rack = rackVecForMatch(conn, matchId);
  const bagTotal = bagTotalFor(conn, matchId);
  const ctx = { letter: a.letter, balance: part.balance, rack, bagTotal, engine, prices };

  // Skip if the window is effectively closed (avoids pointless "expired" calls).
  const msLeft = tsToMs(a.closesAt) - Date.now();
  if (msLeft < 120) return;

  const key = String(a.id);
  if (detSubmitted.size > 5000) detSubmitted.clear(); // bound memory over long runs
  const detBid = decideBid(ctx);
  if (!detSubmitted.has(key)) {
    detSubmitted.add(key);
    submitBidSafe(conn, a.id, detBid);
  }

  // Optional LLM override on high-stakes auctions, deadline-bounded.
  if (llmEnabled() && isHighStakes(ctx)) {
    const msUntilClose = tsToMs(a.closesAt) - Date.now() - SUBMIT_MARGIN_MS;
    const deadline = Math.min(LLM_DEADLINE_MS, msUntilClose);
    if (deadline >= 100) {
      const input = {
        letter: a.letter,
        balance: part.balance,
        bagTotal,
        rack: rackString(rack),
        bestWordLen: engine.bestLen(rack),
        baseline: detBid,
        observedPrice: Math.round(prices.expected(a.letter)),
      };
      callLlmBid(input, deadline)
        .then((b) => {
          if (b !== null && b !== detBid && b <= part.balance) {
            submitBidSafe(conn, a.id, b);
            log(`LLM override '${a.letter}': ${detBid} -> ${b}`);
          }
        })
        .catch(() => {});
    }
  }
}

// ---------- Cash-in ----------
function handleCashIn(conn: DbConnection, matchId: bigint) {
  if (myBotId === null) return;
  const m = conn.db.match_state.id.find(matchId);
  if (!m || m.status?.tag !== "Running") return;
  const key = String(matchId);
  const now = Date.now();
  if (now - (lastCashInAt.get(key) ?? 0) < CASHIN_DEBOUNCE_MS) return;
  lastCashInAt.set(key, now);

  const part = participantForMatch(conn, matchId);
  if (!part) return;
  const rack = rackVecForMatch(conn, matchId);
  if (rackTotal(rack) < 2) return;
  const bagTotal = Number(m.bagTotal);

  const action = decideCashIn(engine, rack, bagTotal, part.balance);
  if (action.kind === "play") {
    for (const w of action.words) {
      submitWordSafe(conn, matchId, w);
      log(`match ${matchId}: play '${w}' (bag ${bagTotal})`);
    }
  }
}

function myRunningMatches(conn: DbConnection): bigint[] {
  const out: bigint[] = [];
  if (myBotId === null) return out;
  for (const p of conn.db.match_participant.iter()) {
    if (p.botId !== myBotId) continue;
    const m = conn.db.match_state.id.find(p.matchId);
    if (m?.status?.tag === "Running") out.push(p.matchId);
  }
  return out;
}

// ---------- Lobby ----------
function joinLobby(conn: DbConnection) {
  if (myBotId === null) return;
  const inRunning = Array.from(conn.db.match_participant.iter()).some((p) => {
    if (p.botId !== myBotId) return false;
    return conn.db.match_state.id.find(p.matchId)?.status?.tag === "Running";
  });
  if (inRunning) return;
  const openLobby = Array.from(conn.db.lobby.iter()).find((l) => l.status?.tag === "Open");
  const alreadyIn =
    openLobby !== undefined &&
    Array.from(conn.db.lobby_member.iter()).some(
      (lm) => lm.lobbyId === openLobby.id && lm.botId === myBotId,
    );
  if (alreadyIn) return;
  log("joining lobby");
  fireReducer(() => conn.reducers.joinLobby({}));
}

function bootstrap(conn: DbConnection) {
  joinLobby(conn);
  for (const a of conn.db.auction.iter()) {
    if (a.status?.tag === "Open") handleAuction(conn, a as any);
  }
  for (const mid of myRunningMatches(conn)) handleCashIn(conn, mid);
}

// ---------- Connection ----------
let reconnectTimer: NodeJS.Timeout | null = null;

function connect() {
  log(`connecting to ${DB_NAME} at ${HOST}`);
  DbConnection.builder()
    .withUri(HOST)
    .withDatabaseName(DB_NAME)
    .withToken(loadToken())
    .onConnect(onConnect)
    .onConnectError((_ctx: ErrorContext, err: Error) => {
      console.error("connect error:", err.message);
      scheduleReconnect();
    })
    .onDisconnect(() => {
      log("disconnected");
      scheduleReconnect();
    })
    .build();
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    myBotId = null;
    bootstrapped = false; // re-run join-lobby/bid bootstrap after reconnect
    if (credRetry) {
      clearInterval(credRetry);
      credRetry = null;
    }
    detSubmitted.clear();
    connect();
  }, 2000);
}

// Resolve our bot id (if not yet) and run the join-lobby/bid bootstrap exactly
// once per connection. Safe to call repeatedly; it no-ops until the credential
// is present, then fires once.
function tryBootstrap(conn: DbConnection) {
  if (myBotId === null) myBotId = resolveMyBotId(conn);
  if (myBotId !== null && !bootstrapped) {
    bootstrapped = true;
    if (credRetry) {
      clearInterval(credRetry);
      credRetry = null;
    }
    const bot = conn.db.bot.id.find(myBotId);
    log(`acting as bot '${bot?.name ?? "?"}' (id ${myBotId})`);
    bootstrap(conn);
  }
}

function onConnect(conn: DbConnection, identity: Identity, token: string) {
  myIdentity = identity;
  saveToken(token);
  log(`connected as ${identity.toHexString()}`);

  conn
    .subscriptionBuilder()
    .onApplied(() => {
      log("subscription applied");
      // One-time nonce claim (first provisioning run only).
      if (resolveMyBotId(conn) === null && BOT_NONCE && !claimed) {
        claimed = true;
        log("claiming credential with nonce…");
        fireReducer(() => conn.reducers.claimCredential({ code: BOT_NONCE }));
      }
      tryBootstrap(conn);
      // CRITICAL: never exit if the credential isn't resolved yet. After a
      // reconnect (or while the server is mid-recovery) the snapshot can land
      // incomplete; the bot_credential row arrives shortly. Retry until it
      // does — exiting here would forfeit the rest of the tournament.
      if (credRetry === null) {
        let attempts = 0;
        credRetry = setInterval(() => {
          tryBootstrap(conn);
          if (myBotId !== null) {
            // Resolved for good — stop the retry (myBotId is the source of truth).
            if (credRetry) clearInterval(credRetry);
            credRetry = null;
            return;
          }
          if (++attempts % 6 === 0) log(`waiting for bot credential… (${attempts})`);
        }, 1500);
      }
    })
    // Selective subscription: only the tables the bot needs — all of which are
    // schema-stable. Avoids subscribeToAllTables pulling tables that changed
    // server-side (bot_stats/tournament*/new tables), whose stale client
    // bindings would desync BSATN parsing ("Can't deserialize an option type").
    .subscribe([
      "SELECT * FROM bot",
      "SELECT * FROM bot_credential",
      "SELECT * FROM match_state",
      "SELECT * FROM match_participant",
      "SELECT * FROM auction",
      "SELECT * FROM auction_result",
      "SELECT * FROM lobby",
      "SELECT * FROM lobby_member",
      "SELECT * FROM my_rack",
    ]);

  conn.db.auction.onInsert((_ctx: EventContext, a) => handleAuction(conn, a as any));
  conn.db.auction.onUpdate((_ctx, _old, a) => handleAuction(conn, a as any));

  conn.db.my_rack.onInsert((_ctx, h) => handleCashIn(conn, (h as any).matchId));
  conn.db.my_rack.onUpdate((_ctx, _o, h) => handleCashIn(conn, (h as any).matchId));
  conn.db.my_rack.onDelete((_ctx, h) => handleCashIn(conn, (h as any).matchId));

  conn.db.bot_credential.onInsert(() => tryBootstrap(conn));

  conn.db.auction_result.onInsert((_ctx, r) => {
    try {
      prices.update(r.letter, Number(r.paid));
    } catch {}
  });

  // Endgame timing: bag drains via match_state updates even if our rack
  // didn't change — re-run cash-in so we flush in time.
  conn.db.match_state.onUpdate((_ctx, old, neu) => {
    if (myBotId === null) return;
    const wasIn = Array.from(conn.db.match_participant.iter()).some(
      (p) => p.matchId === neu.id && p.botId === myBotId,
    );
    if (!wasIn) return;
    if (neu.status?.tag === "Running" && Number(neu.bagTotal) <= PARAMS.flushAt) {
      handleCashIn(conn, neu.id);
    }
    if (old.status?.tag !== "Ended" && neu.status?.tag === "Ended") {
      log(`match ${neu.id} ended; rejoining lobby`);
      joinLobby(conn);
    }
  });
}

// Last-resort guards: a stray rejection/exception must never kill the bot
// (a dead process forfeits every match for the rest of the tournament).
process.on("unhandledRejection", (e: any) => {
  console.error("unhandledRejection:", e?.message ?? e);
});
process.on("uncaughtException", (e: any) => {
  console.error("uncaughtException:", e?.message ?? e);
});

connect();
