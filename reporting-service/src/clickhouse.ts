// Long-range reports from ClickHouse (docker compose --profile analytics): OEE computed from raw
// events at query time by clickhouse/oee_report.sql, same numbers as oee_report() here.
// Raw events of all plants share ClickHouse tables with a site column; this plant's master data,
// definitions and calendar are read live from its PostgreSQL database through a ClickHouse
// database oee_<site>, which ensureClickhouse() creates.
import { join } from "node:path";
import { SITE } from "./bus";
import { DATABASE_URL } from "./db";

const URL_ = process.env.CLICKHOUSE_URL;
const AUTH = "Basic " + btoa(`${process.env.CLICKHOUSE_USER ?? "oee"}:${process.env.CLICKHOUSE_PASSWORD ?? "oee"}`);
const SQL_FILE = process.env.CLICKHOUSE_REPORT ?? join(import.meta.dir, "../../clickhouse/oee_report.sql");
let report: string | null = null;
const PLANT_DB = `oee_${SITE.replaceAll("-", "_")}`;

async function ch(query: string) {
  const r = await fetch(`${URL_}/`, { method: "POST", body: query, headers: { Authorization: AUTH } });
  if (!r.ok) throw new Error(`clickhouse: ${(await r.text()).slice(0, 300)}`);
  return r.text();
}

// The plant's tables in ClickHouse: PostgreSQL-engine tables over its database (small, read on
// every query, so a new definition counts at once; replaced on every start, so their column
// types follow the schema) and the calendar as a dictionary (cached,
// reloaded hourly). PG_HOST is PostgreSQL as ClickHouse reaches it.
export async function ensureClickhouse() {
  if (!URL_) return;
  const u = new URL(DATABASE_URL);
  const host = process.env.PG_HOST ?? `${u.hostname}:${u.port || 5432}`;
  const [h, port] = host.split(":");
  const db = u.pathname.slice(1),
    user = decodeURIComponent(u.username),
    pw = decodeURIComponent(u.password);
  const q = (x: string) => `'${x.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
  const pg = (table: string) => `PostgreSQL(${q(`${h}:${port}`)}, ${q(db)}, ${q(table)}, ${q(user)}, ${q(pw)})`;
  await ch(`CREATE DATABASE IF NOT EXISTS ${PLANT_DB}`);
  for (const ddl of [
    `CREATE OR REPLACE TABLE ${PLANT_DB}.pg_machine (id Int32, feeder_id Nullable(Int32)) ENGINE = ${pg("machine")}`,
    `CREATE OR REPLACE TABLE ${PLANT_DB}.pg_machine_product (machine_id Int32, product_id Int32, ideal_cycle_s Decimal(8, 2)) ENGINE = ${pg("machine_product")}`,
    `CREATE OR REPLACE TABLE ${PLANT_DB}.pg_feeder_chain (leaf Int32, member Int32, depth Int32) ENGINE = ${pg("ch_feeder_chain")}`,
    `CREATE OR REPLACE TABLE ${PLANT_DB}.pg_plant (stale_s Int32) ENGINE = ${pg("ch_plant")}`,
    `CREATE OR REPLACE TABLE ${PLANT_DB}.pg_segment_class (version Int64, color_id Int16, supply_id Int16, time_class String,
       valid_from DateTime('UTC'), valid_to DateTime('UTC')) ENGINE = ${pg("ch_segment_class")}`,
    `CREATE DICTIONARY IF NOT EXISTS ${PLANT_DB}.calendar (
       hour DateTime('UTC'), shift_start DateTime('UTC'), day_start DateTime('UTC'), week_start DateTime('UTC')
     ) PRIMARY KEY hour
       SOURCE(POSTGRESQL(host ${q(h)} port ${port} user ${q(user)} password ${q(pw)} db ${q(db)} table 'calendar_hour'))
       LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 3600 MAX 7200)`,
  ])
    await ch(ddl);
}

export const clickhouseEnabled = !!URL_;

// Where a report runs when the caller does not say: PostgreSQL's rollups answer short ranges in
// milliseconds; ClickHouse wins on long ranges and on every machine at once
// (bench/clickhouse.ts: 0.8 s vs 8.7 s for 200 machines over 182 days, 0.36 s vs 147 ms for the
// plant over 30 days).
export function pickSource(days: number, by: string, machine: number | null) {
  if (!URL_) return "postgres";
  if (by === "machine" && machine === null) return days > 7 ? "clickhouse" : "postgres";
  return days > 60 ? "clickhouse" : "postgres";
}

const chTime = (iso: string) => iso.replace("T", " ").replace("Z", "");
export async function clickhouseReport(p: { grain: string; from: string; to: string; by: string; machine: number | null; version: number | null }) {
  report ??= (await Bun.file(SQL_FILE).text()).replaceAll("PLANT_DB", PLANT_DB);
  const q = new URLSearchParams({
    param_from: chTime(p.from),
    param_to: chTime(p.to),
    param_now: chTime(new Date().toISOString()),
    param_site: SITE,
    param_grain: p.grain,
    param_by: p.by,
    param_machine: String(p.machine ?? 0),
    param_version: String(p.version ?? 0),
    default_format: "JSONEachRow",
    output_format_json_quote_64bit_integers: "0",
  });
  const r = await fetch(`${URL_}/?${q}`, { method: "POST", body: report, headers: { Authorization: AUTH } });
  if (!r.ok) throw new Error(`clickhouse: ${(await r.text()).slice(0, 300)}`);
  return (await r.text())
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const x = JSON.parse(l);
      return { ...x, bucket: new Date(x.bucket.replace(" ", "T") + "Z").toISOString(), machine_id: p.by === "machine" ? x.machine_id : null };
    });
}
