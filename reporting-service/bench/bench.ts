// Times the report queries against whatever history is in the database, and compares the
// rollup path with computing straight from raw events. Prints a Markdown table.
//   bun bench/bench.ts [--runs 7]
import { cpus, totalmem } from "node:os";
import { connect } from "../src/db";

const i = process.argv.indexOf("--runs");
const RUNS = i > 0 ? Number(process.argv[i + 1]) : 7;
const sql = connect(undefined, 2);

// The backfilled history (ignores the hand-check shift and throughput bursts, which are dated 2025).
const [{ lo, hi }] = await sql`select min(ts) lo, max(ts) hi from lamp_event where ts > now() - interval '400 days'`;
const end = new Date(Math.floor(Date.now() / 36e5) * 36e5);
const ago = (days: number) => new Date(end.getTime() - days * 864e5).toISOString();
const E = end.toISOString();
const [{ m1 }] = await sql`select id m1 from machine where code = 'IM-005'`;

type Case = { name: string; q: () => PromiseLike<readonly unknown[]>; raw?: () => PromiseLike<readonly unknown[]>; runs?: number };
const rep = (g: string, from: string, by = "plant", m: number | null = null) => () =>
  sql`select * from oee_report(${g}, ${from}::timestamptz, ${E}::timestamptz, ${m}::smallint, ${by})`;
const raw = (g: string, from: string, by = "plant", m: number | null = null) => () =>
  sql`select * from oee_report_raw(${g}, ${from}::timestamptz, ${E}::timestamptz, ${m}::smallint, ${by})`;
const histDays = Math.floor((end.getTime() - new Date(lo).getTime()) / 864e5);

const cases: Case[] = [
  { name: "Plant, by hour, last 24 h", q: rep("hour", ago(1)), raw: raw("hour", ago(1)) },
  { name: "Plant, by shift, last 7 days", q: rep("shift", ago(7)), raw: raw("shift", ago(7)) },
  { name: "Plant, by day, last 30 days", q: rep("day", ago(30)), raw: raw("day", ago(30)) },
  { name: `Plant, by week, all ${histDays} days`, q: rep("week", ago(histDays)), raw: raw("week", ago(histDays)), runs: 3 },
  { name: "One machine, by shift, last 7 days", q: rep("shift", ago(7), "plant", m1), raw: raw("shift", ago(7), "plant", m1) },
  { name: `One machine, by week, all ${histDays} days`, q: rep("week", ago(histDays), "plant", m1), raw: raw("week", ago(histDays), "plant", m1) },
  { name: "Every machine, by day, last 30 days (6,000 rows)", q: rep("day", ago(30), "machine") },
  { name: `Every machine, whole range, all ${histDays} days`, q: rep("all", ago(histDays), "machine"), raw: raw("all", ago(histDays), "machine"), runs: 3 },
  { name: "Plant, by day, last 30 days, definitions as of version 7", q: () =>
      sql`select * from oee_report('day', ${ago(30)}::timestamptz, ${E}::timestamptz, null, 'plant', 7)` },
  { name: "Downtime Pareto, last 7 days", q: () => sql`select * from loss_by_state(${ago(7)}::timestamptz, ${E}::timestamptz)` },
  { name: "Timeline, one line (10 machines), 24 h, from raw events", q: () =>
      sql`select * from state_timeline(${ago(1)}::timestamptz, ${E}::timestamptz, (select array_agg(id) from machine where line_id = 1))` },
];

async function time(f: () => PromiseLike<readonly unknown[]>, runs: number) {
  await f();   // warm-up: plans and cache
  const t: number[] = [];
  let rows = 0;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    rows = (await f()).length;
    t.push(performance.now() - t0);
  }
  t.sort((a, b) => a - b);
  return { median: t[Math.floor(t.length / 2)], rows };
}

// Same numbers both ways? Compare OEE per bucket.
function maxDiff(a: any[], b: any[]) {
  if (a.length !== b.length) return Infinity;
  return Math.max(0, ...a.map((r, i) => Math.abs((r.oee ?? 0) - (b[i].oee ?? 0))));
}

const counts = await sql`
  select (select count(*) from lamp_event where ts >= ${lo}::timestamptz) lamp, (select count(*) from part_count where ts >= ${lo}::timestamptz) counts,
         (select count(*) from lamp_hourly where hour >= ${lo}::timestamptz) hourly, (select count(*) from machine) machines,
         pg_size_pretty(hypertable_size('lamp_event')) lamp_size, pg_size_pretty(hypertable_size('part_count')) count_size,
         pg_size_pretty(hypertable_size('lamp_hourly')) hourly_size,
         (select extversion from pg_extension where extname = 'timescaledb') ts_version, version() pg`;
const c = counts[0];
console.log(`## Benchmark ${new Date().toISOString().slice(0, 10)}\n`);
console.log(`- Machine: ${cpus()[0].model}, ${cpus().length} threads, ${Math.round(totalmem() / 2 ** 30)} GB RAM; database in Docker on the same laptop`);
console.log(`- ${String(c.pg).split(" on ")[0]}, TimescaleDB ${c.ts_version}`);
console.log(`- Data: ${c.machines} machines, ${new Date(lo).toISOString().slice(0, 10)} to ${new Date(hi).toISOString().slice(0, 10)} (${histDays} days)`);
console.log(`- Raw: ${c.lamp.toLocaleString("en")} lamp events (${c.lamp_size} compressed), ${c.counts.toLocaleString("en")} part counts (${c.count_size}); rollup: ${c.hourly.toLocaleString("en")} lamp-hours (${c.hourly_size})`);
console.log(`- Median of ${RUNS} runs after one warm-up (3 runs for the whole-history raw queries), timed from the client\n`);
console.log(`| Query | Rows | From rollups | From raw events | Speed-up | Max OEE difference |`);
console.log(`|---|---:|---:|---:|---:|---:|`);
for (const k of cases) {
  const a = await time(k.q, k.runs ?? RUNS);
  let rawCell = "", speed = "", diff = "";
  if (k.raw) {
    const b = await time(k.raw, k.runs ?? Math.min(RUNS, 3));
    rawCell = `${b.median.toFixed(0)} ms`;
    speed = `${(b.median / a.median).toFixed(0)}×`;
    diff = maxDiff(await k.q() as any[], await k.raw() as any[]).toExponential(1);
  }
  console.log(`| ${k.name} | ${a.rows} | ${a.median.toFixed(1)} ms | ${rawCell} | ${speed} | ${diff} |`);
}
await sql.end();
