// The OEE reports three ways: PostgreSQL from its hourly rollups, PostgreSQL from raw events,
// and ClickHouse from raw events (clickhouse/oee_report.sql). Same ranges as bench.ts; checks
// that all three give the same OEE. Needs the analytics profile and tools/clickhouse-backfill.sh.
//   bun bench/clickhouse.ts [--runs 7] [--no-pg-raw]
import { connect } from "../src/db";

const arg = (k: string) => process.argv.indexOf(k);
const RUNS = arg("--runs") > 0 ? Number(process.argv[arg("--runs") + 1]) : 7;
const PG_RAW = arg("--no-pg-raw") < 0;
const CH_URL = process.env.CLICKHOUSE_URL ?? "http://localhost:8123";
const CH_AUTH = "Basic " + btoa(`oee:${process.env.CLICKHOUSE_PASSWORD ?? "oee"}`);
const SITE = process.env.SITE ?? "sg01";
const REPORT = (await Bun.file(new URL("../../clickhouse/oee_report.sql", import.meta.url)).text()).replaceAll("PLANT_DB", `oee_${SITE.replaceAll("-", "_")}`);
const sql = connect(undefined, 2);

const [{ lo }] = await sql`select min(ts) lo from lamp_event where ts > now() - interval '400 days'`;
const end = new Date(Math.floor(Date.now() / 36e5) * 36e5);
const now = new Date();
const ago = (days: number) => new Date(end.getTime() - days * 864e5).toISOString();
const E = end.toISOString();
const histDays = Math.floor((end.getTime() - new Date(lo).getTime()) / 864e5);
const [{ m1 }] = await sql`select id m1 from machine where code = 'IM-005'`;

const chTime = (d: string) => d.replace("T", " ").replace("Z", "");
async function ch(p: { grain: string; from: string; by?: string; machine?: number; version?: number }) {
  const q = new URLSearchParams({
    param_from: chTime(p.from), param_to: chTime(E), param_now: chTime(now.toISOString()),
    param_site: SITE, param_grain: p.grain, param_by: p.by ?? "plant", param_machine: String(p.machine ?? 0), param_version: String(p.version ?? 0),
    default_format: "JSONEachRow", output_format_json_quote_64bit_integers: "0",
  });
  const r = await fetch(`${CH_URL}/?${q}`, { method: "POST", body: REPORT, headers: { Authorization: CH_AUTH } });
  if (!r.ok) throw new Error(await r.text());
  return (await r.text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const rep = (g: string, from: string, by = "plant", m: number | null = null, v: number | null = null) => () =>
  sql`select * from oee_report(${g}, ${from}::timestamptz, ${E}::timestamptz, ${m}::smallint, ${by}, ${v}::bigint)`;
const raw = (g: string, from: string, by = "plant", m: number | null = null) => () =>
  sql`select * from oee_report_raw(${g}, ${from}::timestamptz, ${E}::timestamptz, ${m}::smallint, ${by}, null, ${now}::timestamptz)`;

type Q = () => PromiseLike<readonly any[]>;
type Case = { name: string; pg: Q; pgRaw?: Q; ch: Q; slow?: boolean };
const cases: Case[] = [
  { name: "Plant, by hour, last 24 h", pg: rep("hour", ago(1)), pgRaw: raw("hour", ago(1)), ch: () => ch({ grain: "hour", from: ago(1) }) },
  { name: "Plant, by shift, last 7 days", pg: rep("shift", ago(7)), pgRaw: raw("shift", ago(7)), ch: () => ch({ grain: "shift", from: ago(7) }) },
  { name: "Plant, by day, last 30 days", pg: rep("day", ago(30)), pgRaw: raw("day", ago(30)), ch: () => ch({ grain: "day", from: ago(30) }) },
  { name: `Plant, by week, all ${histDays} days`, pg: rep("week", ago(histDays)), pgRaw: raw("week", ago(histDays)),
    ch: () => ch({ grain: "week", from: ago(histDays) }), slow: true },
  { name: "One machine, by shift, last 7 days", pg: rep("shift", ago(7), "plant", m1), pgRaw: raw("shift", ago(7), "plant", m1),
    ch: () => ch({ grain: "shift", from: ago(7), machine: m1 }) },
  { name: `One machine, by week, all ${histDays} days`, pg: rep("week", ago(histDays), "plant", m1), pgRaw: raw("week", ago(histDays), "plant", m1),
    ch: () => ch({ grain: "week", from: ago(histDays), machine: m1 }) },
  { name: "Every machine, by day, last 30 days", pg: rep("day", ago(30), "machine"), ch: () => ch({ grain: "day", from: ago(30), by: "machine" }) },
  { name: `Every machine, whole range, all ${histDays} days`, pg: rep("all", ago(histDays), "machine"), pgRaw: raw("all", ago(histDays), "machine"),
    ch: () => ch({ grain: "all", from: ago(histDays), by: "machine" }), slow: true },
  { name: "Plant, by day, last 30 days, definitions as of version 7", pg: rep("day", ago(30), "plant", null, 7),
    ch: () => ch({ grain: "day", from: ago(30), version: 7 }) },
];

async function time(f: Q, runs: number) {
  await f();   // warm-up
  const t: number[] = [];
  let rows: readonly any[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    rows = await f();
    t.push(performance.now() - t0);
  }
  t.sort((a, b) => a - b);
  return { median: t[Math.floor(t.length / 2)], rows };
}
// OEE per (bucket, machine); PostgreSQL gives null for the plant's machine, ClickHouse 0.
const when = (b: Date | string) => b instanceof Date ? b.getTime() : Date.parse(b.replace(" ", "T") + "Z");
const key = (r: any) => `${when(r.bucket)}/${r.machine_id ?? 0}`;
// All four ratios: OEE alone can hide a difference (run time cancels out of A x P), as a
// lost lamp event once showed.
const RATIOS = ["availability", "performance", "quality", "oee"] as const;
function maxDiff(a: readonly any[], b: readonly any[]) {
  if (a.length !== b.length) return Infinity;
  const m = new Map(b.map((r) => [key(r), r]));
  return Math.max(0, ...a.flatMap((r) => {
    const o = m.get(key(r));
    return o === undefined ? [Infinity] : RATIOS.map((k) => Math.abs((r[k] ?? 0) - (o[k] ?? 0)));
  }));
}
const ms = (x: number) => x >= 1000 ? `${(x / 1000).toFixed(1)} s` : `${x.toFixed(x < 100 ? 1 : 0)} ms`;

const [ver] = await (await fetch(`${CH_URL}/?query=${encodeURIComponent("SELECT version()")}`, { headers: { Authorization: CH_AUTH } })).text().then((t) => t.split("\n"));
console.log(`ClickHouse ${ver}; median of ${RUNS} runs after one warm-up (3 for whole-history queries), timed from the client\n`);
console.log(`| Query | Rows | PostgreSQL, rollups | PostgreSQL, raw | ClickHouse, raw | Max difference (A, P, Q, OEE) |`);
console.log(`|---|---:|---:|---:|---:|---:|`);
for (const k of cases) {
  const runs = k.slow ? Math.min(RUNS, 3) : RUNS;
  const a = await time(k.pg, runs);
  const b = PG_RAW && k.pgRaw ? await time(k.pgRaw, Math.min(runs, 3)) : null;
  const c = await time(k.ch, runs);
  const diff = Math.max(maxDiff(a.rows, c.rows), b ? maxDiff(b.rows, c.rows) : 0);
  console.log(`| ${k.name} | ${c.rows.length} | ${ms(a.median)} | ${b ? ms(b.median) : ""} | ${ms(c.median)} | ${diff.toExponential(1)} |`);
}
await sql.end();
