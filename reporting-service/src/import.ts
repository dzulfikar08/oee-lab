// Bulk import of history in the contract's NDJSON format, one message per line:
//   {"topic": "oee/v1/{site}/{area}/{line}/{machine}/{state|count}", "payload": {...}}
// Same validation as the live ingest. Rows go through a staging table and
// INSERT ... ON CONFLICT DO NOTHING, so importing the same file twice is safe.
// Afterwards the hourly rollups are built for the imported range and old chunks compressed.
//
//   bun src/import.ts < history.ndjson
import { connect } from "./db";
import { migrate } from "./migrate";
import { parseMessage } from "./contract";
import { loadLookups, resolve } from "./writer";

const sql = connect(undefined, 4);
await migrate(sql);
const l = await loadLookups(sql);
const FLUSH = 250_000;

// History arrives machine by machine, so every flush touches every chunk. If the compression
// policy compresses a chunk mid-import, later inserts into it are several times slower.
// Pause the policies; the import compresses at the end.
const jobs = await sql`select job_id from timescaledb_information.jobs where proc_name = 'policy_compression'`;
for (const j of jobs) await sql`select alter_job(${j.job_id}::int, scheduled => false)`;
const resume = async () => {
  for (const j of jobs) await sql`select alter_job(${j.job_id}::int, scheduled => true)`;
};
process.on("SIGINT", async () => {
  await resume();
  process.exit(130);
});
const t0 = performance.now();

let lamp: string[] = [];
let count: string[] = [];
let power: string[] = [];
let reason: string[] = [];
let lines = 0,
  rejected = 0,
  inserted = 0;
let minTs = Infinity,
  maxTs = -Infinity;
const reasons: Record<string, number> = {};
const enc = new TextEncoder();

async function copy(table: string, cols: string, rows: string[]) {
  if (!rows.length) return;
  const n = await sql.begin(async (tx) => {
    await tx.unsafe(`create temp table stage (like ${table} including defaults) on commit drop`);
    const w = await tx.unsafe(`copy stage (${cols}) from stdin`).writable();
    await new Promise<void>((res, rej) => {
      w.on("error", rej);
      w.end(rows.join(""), () => res());
    });
    const r = await tx.unsafe(`insert into ${table} (${cols}) select ${cols} from stage on conflict do nothing`);
    return r.count;
  });
  inserted += n;
}
async function flush() {
  const a = lamp,
    b = count,
    c = power,
    d = reason;
  lamp = [];
  count = [];
  power = [];
  reason = [];
  await copy("stop_reason", "machine_id, stop_ts, ts, seq, reason_id, failure_mode, failure_mechanism, failure_cause, item, note", d);
  await copy("power_event", "feeder_id, ts, seq, supply_id, voltage_v", c);
  await copy("lamp_event", "machine_id, ts, seq, color_id, product_id", a);
  await copy("part_count", "machine_id, ts, seq, product_id, window_s, good, reject, rework", b);
}

for await (const text of console) {
  if (!text) continue;
  lines++;
  let rec: { topic: string; payload: unknown };
  try {
    rec = JSON.parse(text);
  } catch {
    rejected++;
    reasons.bad_json = (reasons.bad_json ?? 0) + 1;
    continue;
  }
  const p = parseMessage(String(rec.topic).replaceAll("/", "."), enc.encode(JSON.stringify(rec.payload)));
  const err = p.ok ? resolve(l, p.kind, p.msg) : p.reason;
  if (!p.ok || err) {
    rejected++;
    reasons[err!] = (reasons[err!] ?? 0) + 1;
    continue;
  }
  const m = p.msg;
  const t = Date.parse(m.ts);
  if (t < minTs) minTs = t;
  if (t > maxTs) maxTs = t;
  if (p.kind === "power") {
    const w = p.msg;
    const supply = w.energized ? 1 : { UTILITY: 3, TRIP: 4, ISOLATED: 5, UNKNOWN: 6 }[w.cause ?? "UNKNOWN"];
    power.push(`${l.feeder.get(w.feeder)}\t${w.ts}\t${w.seq}\t${supply}\t${w.voltage_v ?? "\\N"}\n`);
  } else if (p.kind === "reason") {
    const r = p.msg;
    const n = (v: string | undefined) => (v === undefined ? "\\N" : v.replace(/[\t\n\\]/g, " "));
    reason.push(
      `${l.machine.get(r.machine)}\t${r.stop_ts}\t${r.ts}\t${r.seq}\t${l.reason.get(r.reason)}\t${n(r.failure?.mode)}\t${n(r.failure?.mechanism)}\t${n(r.failure?.cause)}\t${n(r.item)}\t${n(r.note)}\n`,
    );
  } else if (p.kind === "state") {
    const s = p.msg;
    lamp.push(`${l.machine.get(s.machine)}\t${s.ts}\t${s.seq}\t${l.color.get(s.color)}\t${s.product ? l.product.get(s.product) : "\\N"}\n`);
  } else {
    const c = p.msg;
    count.push(`${l.machine.get(c.machine)}\t${c.ts}\t${c.seq}\t${l.product.get(c.product)}\t${c.window_s}\t${c.good}\t${c.reject}\t${c.rework ?? 0}\n`);
  }
  if (lamp.length + count.length + power.length + reason.length >= FLUSH) {
    await flush();
    process.stderr.write(`\r${lines} lines, ${inserted} inserted, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  }
}
await flush();
const loadS = (performance.now() - t0) / 1000;
console.error(`\nimported ${lines} lines: ${inserted} new rows, ${lines - rejected - inserted} duplicates, ${rejected} rejected ${JSON.stringify(reasons)} in ${loadS.toFixed(1)} s`);

if (lines - rejected > 0) {
  const H = 3_600_000;
  const from = Math.floor(minTs / H) * H;
  const to = Math.ceil((maxTs + 1) / H) * H;
  const t1 = performance.now();
  // Build lamp_hourly month by month for every machine.
  for (let a = from; a < to; a += 30 * 24 * H) {
    const b = Math.min(to, a + 30 * 24 * H);
    // the live refresher may be rebuilding the open hour: take its lock so the two never collide
    await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(4711)`;
      await tx`select rollup_lamp(${new Date(a).toISOString()}::timestamptz, ${new Date(b).toISOString()}::timestamptz)`;
    });
  }
  // The open hour after the import is the live refresher's job.
  await sql`delete from rollup_dirty`;
  const t2 = performance.now();
  await sql`call refresh_continuous_aggregate('part_count_hourly', ${new Date(from).toISOString()}::timestamptz, ${new Date(Math.min(to, Date.now() - H)).toISOString()}::timestamptz)`;
  const t3 = performance.now();
  const [{ n }] = await sql`
    select count(*)::int n from (
      select compress_chunk(c, if_not_compressed => true) from show_chunks('lamp_event', older_than => interval '14 days') c
      union all
      select compress_chunk(c, if_not_compressed => true) from show_chunks('part_count', older_than => interval '14 days') c
      union all
      select compress_chunk(c, if_not_compressed => true) from show_chunks('power_event', older_than => interval '14 days') c
      union all
      select compress_chunk(c, if_not_compressed => true) from show_chunks('lamp_hourly', older_than => interval '7 days') c) x`;
  const t4 = performance.now();
  console.error(`lamp rollup ${((t2 - t1) / 1000).toFixed(1)} s, count aggregate ${((t3 - t2) / 1000).toFixed(1)} s, compressed ${n} chunks in ${((t4 - t3) / 1000).toFixed(1)} s`);
}
await resume();
await sql.end();
