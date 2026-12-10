import { connect, ensureDatabase } from "./db";
import { migrate } from "./migrate";
import { connectBus } from "./bus";
import { startIngest, consumerLag, followCommitted } from "./ingest";
import { startRollup } from "./rollup";
import { LiveHub } from "./live";
import { api } from "./api";
import { ensureClickhouse } from "./clickhouse";

await ensureDatabase();
const sql = connect(undefined, 10 + Number(process.env.WRITERS ?? 4));
await migrate(sql);
const nc = await connectBus("reporting-service");
await ensureClickhouse().catch((e) => console.error("ClickHouse setup failed (reports stay on PostgreSQL):", e.message));
const hub = new LiveHub();
await hub.seedFromDb(sql);
await hub.seedCounts(sql);
setInterval(() => hub.seedCounts(sql).catch((e) => console.error("count seed failed:", e.message)), 30_000);
await hub.follow(nc);

const rollup = startRollup(sql, (rows, ms) => hub.broadcast("rollup", { rows, ms: Math.round(ms), at: new Date().toISOString() }));
let lastCodes = new Map<number, string>();
const countTimer = setInterval(() => hub.flushCounts(nc, lastCodes), 1000);
const onCommitted: Parameters<typeof startIngest>[2] = (states, codes, oldestCount, powers, feeders, reasons, counts) => {
  lastCodes = codes;
  if (counts.length) hub.addCounts(counts);
  if (reasons.length) hub.publishReasons(nc, reasons, codes);
  if (states.length) hub.publishCommitted(nc, states, codes);
  if (powers.length) hub.publishPower(nc, powers, feeders);
  rollup.countsFrom(oldestCount);
  rollup.poke(5000);
};
// INGEST=external: the Rust ingest worker (ingest-worker/) consumes and writes; this service
// keeps the live board and the rollups from its "committed" notices.
const external = process.env.INGEST === "external";
const committed = await followCommitted(nc, sql, onCommitted);
const ingest = external ? { stop: async () => {} } : await startIngest(nc, sql, onCommitted);
console.log(`ingest: ${external ? "external worker" : "in this service"}`);

const app = api({
  sql, hub,
  lag: () => consumerLag(nc),
  onDefinitionsChanged: () => hub.broadcast("definitions", { at: new Date().toISOString() }),
  onLayoutChanged: (revision) => hub.broadcast("layout", { revision }),
});

const port = Number(process.env.PORT ?? 8787);
const server = Bun.serve({ port, fetch: app.fetch, idleTimeout: 60 });
console.log(`reporting service on :${port}`);

const shutdown = async () => {
  console.log("shutting down");
  rollup.stop();
  clearInterval(countTimer);   // it publishes, and the connection is about to close
  await ingest.stop();
  committed.stop();
  await nc.drain();
  server.stop();
  await sql.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
