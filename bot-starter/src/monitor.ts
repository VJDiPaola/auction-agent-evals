// Live telemetry: read our bot's real performance from the server (no token
// needed; all read tables are public). Use this while tuning to see how
// config changes play out against the real field.
//
//   npx tsx src/monitor.ts [botName] [recentMatches]

import { DbConnection } from "./module_bindings/index.js";

const HOST = process.env.STDB_HOST ?? "https://maincloud.spacetimedb.com";
const DB = process.env.STDB_DB ?? "scrabblebot";
const BOT_NAME = process.argv[2] ?? process.env.BOT_NAME ?? "TheEcho";
const RECENT = Number(process.argv[3] ?? 12);

let done = false;
const fin = (c: number) => {
  if (!done) {
    done = true;
    setTimeout(() => process.exit(c), 200);
  }
};

DbConnection.builder()
  .withUri(HOST)
  .withDatabaseName(DB)
  .onConnect((conn) => {
    conn
      .subscriptionBuilder()
      .onApplied(() => {
        try {
          report(conn);
        } catch (e: any) {
          console.error("report error:", e?.message ?? e);
        }
        fin(0);
      })
      .subscribeToAllTables();
  })
  .onConnectError((_c, e) => {
    console.error("connect error:", e.message);
    fin(1);
  })
  .onDisconnect(() => {})
  .build();

setTimeout(() => fin(2), 20000);

function report(conn: DbConnection) {
  const me = [...conn.db.bot.iter()].find((b) => b.name === BOT_NAME);
  if (!me) {
    console.log(`bot '${BOT_NAME}' not found`);
    return;
  }
  const myId = me.id;

  // ELO leaderboard (real bots only).
  const stats = [...conn.db.bot_stats.iter()];
  const botById = new Map([...conn.db.bot.iter()].map((b) => [b.id, b] as const));
  const realStats = stats
    .filter((s) => !botById.get(s.botId)?.isSimulated)
    .sort((a, b) => b.rating - a.rating);
  console.log(`=== ELO leaderboard (real bots) ===`);
  let rank = 0;
  for (const s of realStats) {
    rank++;
    const b = botById.get(s.botId);
    const mark = s.botId === myId ? "  <== US" : "";
    const wr = s.matchesPlayed ? ((s.wins / s.matchesPlayed) * 100).toFixed(0) : "0";
    console.log(
      `  ${String(rank).padStart(2)}. ${(b?.name ?? "?").padEnd(18)} elo ${s.rating}  ` +
        `played ${s.matchesPlayed}  wins ${s.wins} (${wr}%)  totScore ${s.totalScore}${mark}`,
    );
  }

  // Our recent ended matches: placement + score.
  console.log(`\n=== ${BOT_NAME} recent matches (last ${RECENT}) ===`);
  const myParts = [...conn.db.match_participant.iter()].filter((p) => p.botId === myId);
  const ended = myParts
    .map((p) => ({ p, m: conn.db.match_state.id.find(p.matchId) }))
    .filter((x) => x.m && x.m.status?.tag === "Ended")
    .sort((a, b) => Number((b.m!.id as bigint) - (a.m!.id as bigint)))
    .slice(0, RECENT);

  let places: number[] = [];
  let scores: number[] = [];
  for (const { p, m } of ended) {
    const field = [...conn.db.match_participant.iter()]
      .filter((q) => q.matchId === m!.id)
      .sort((a, b) => Number((b.score as bigint) - (a.score as bigint)));
    const place = field.findIndex((q) => q.botId === myId) + 1;
    places.push(place);
    scores.push(Number(p.score));
    const topName = botById.get(field[0].botId)?.name ?? "?";
    console.log(
      `  match ${String(m!.id).padStart(4)}  place ${place}/${field.length}  score ${String(p.score).padStart(4)}  ` +
        `(winner ${topName} ${field[0].score})`,
    );
  }
  if (places.length) {
    const avgP = places.reduce((a, b) => a + b, 0) / places.length;
    const avgS = scores.reduce((a, b) => a + b, 0) / scores.length;
    const wins = places.filter((p) => p === 1).length;
    console.log(
      `\n  summary: avg place ${avgP.toFixed(2)}  avg score ${avgS.toFixed(0)}  ` +
        `wins ${wins}/${places.length} (${((wins / places.length) * 100).toFixed(0)}%)`,
    );
  } else {
    console.log("  (no ended matches yet)");
  }
}
