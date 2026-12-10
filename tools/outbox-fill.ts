// Adds N messages to a copy of the gateway's outbox, as if the broker had been away for a long
// time. Part counts with zero parts, timestamped a minute ago: the full ingest path, no change
// to any report. Used by tools/outbox-replay.sh.
//   bun tools/outbox-fill.ts outbox.db 200000
import { Database } from "bun:sqlite";

const [path, nArg] = process.argv.slice(2);
const N = Number(nArg ?? 200_000);
const reg = await Bun.file(new URL("../contract/assets/plant-sg01.json", import.meta.url)).json();
const db = new Database(path);
const ts = new Date(Math.floor((Date.now() - 60_000) / 60_000) * 60_000).toISOString();
const run = (Date.now() % 1e6) * 1e6;
const ins = db.prepare("insert into outbox (topic, payload, created_ms) values (?, ?, ?)");
db.transaction(() => {
  for (let i = 0; i < N; i++) {
    const m = reg.machines[i % reg.machines.length];
    const payload = { schema: "oee.part-count/1", machine: m.code, seq: 1e12 + run + i, ts, window_s: 60,
                      product: m.products[0].product, good: 0, reject: 0 };
    ins.run(`oee.v1.${m.site}.${m.area}.${m.line}.${m.code}.count`, JSON.stringify(payload), Date.now());
  }
})();
db.exec("pragma wal_checkpoint(truncate)");
const { n } = db.query("select count(*) n from outbox").get() as { n: number };
console.log(`outbox: ${n} waiting; ts ${ts}, seq ${1e12 + run} to ${1e12 + run + N - 1}`);
db.close();
