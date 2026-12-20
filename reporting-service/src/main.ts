import { connect, ensureDatabase } from "./db";
import { migrate } from "./migrate";
import { connectBus } from "./bus";
import { startIngest, consumerLag, followCommitted } from "./ingest";
import { startRollup } from "./rollup";
import { LiveHub } from "./live";
import { followLive } from "./livepath";
import { api } from "./api";
import { stats } from "./stats";
import { ensureClickhouse } from "./clickhouse";
import { SharedCache } from "./cache";

await ensureDatabase();
const sql = connect(undefined, 10 + Number(process.env.WRITERS ?? 4));
await migrate(sql);
const nc = await connectBus("reporting-service");
// ClickHouse may start later (it is a compose profile): retried in the background; until it is
// set up, reports fall back to PostgreSQL. Not awaited; the loop catches its own errors.
void (async () => {
  for (let i = 0; ; i++) {
    try {
      await ensureClickhouse();
      if (i) console.log("ClickHouse set up");
      return;
    } catch (e) {
      if (i === 0) console.error("ClickHouse not set up yet, retrying every 10 s:", (e as Error).message);
      await Bun.sleep(10_000);
    }
  }
})();
const hub = new LiveHub();
await hub.seedFromDb(sql);
await hub.seedCounts(sql);
setInterval(() => hub.seedCounts(sql).catch((e) => console.error("count seed failed:", e.message)), 30_000);
await hub.follow(nc);
await followLive(nc, sql, hub); // the floor screen, beside the archive (livepath.ts)

// Reports are shared between viewers (cache.ts). A rollup refresh makes them out of date (the
// next request recomputes, viewers get the previous result meanwhile); a new definition drops
// them, before the browsers hear of it.
const cache = new SharedCache();
const rollup = startRollup(sql, (rows, ms) => {
  stats.rollups++;
  stats.rollupMs.push(ms);
  cache.invalidate();
  hub.broadcast("rollup", { rows, ms: Math.round(ms), at: new Date().toISOString() });
});
let lastCodes = new Map<number, string>();
const countTimer = setInterval(() => hub.flushCounts(nc, lastCodes), 1000);
const onCommitted: Parameters<typeof startIngest>[2] = (states, codes, oldestCount, powers, feeders, reasons, counts) => {
  lastCodes = codes;
  if (counts.length) hub.addCounts(counts);
  // lamp states, reasons and power were shown by the live path already; the commit moves the
  // archive watermark, the shift counts and the rollups
  if (states.length) hub.archived(states);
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
  sql,
  hub,
  cache,
  lag: () => consumerLag(nc),
  onDefinitionsChanged: () => {
    cache.invalidate(true);
    hub.broadcast("definitions", { at: new Date().toISOString() });
  },
  onLayoutChanged: (revision) => hub.broadcast("layout", { revision }),
});

const port = Number(process.env.PORT ?? 8787);
const server = Bun.serve({ port, fetch: app.fetch, idleTimeout: 60 });
console.log(`reporting service on :${port}`);

const shutdown = async () => {
  console.log("shutting down");
  rollup.stop();
  clearInterval(countTimer); // it publishes, and the connection is about to close
  await ingest.stop();
  committed.stop();
  await nc.drain();
  // Not awaited: a graceful stop waits for open requests, and the floor screens' event streams never end.
  void server.stop();
  await sql.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
