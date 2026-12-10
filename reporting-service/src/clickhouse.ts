// Long-range reports from ClickHouse (docker compose --profile analytics): OEE computed from raw
// events at query time by clickhouse/oee_report.sql, same numbers as oee_report() here.
import { join } from "node:path";

const URL_ = process.env.CLICKHOUSE_URL;
const AUTH = "Basic " + btoa(`${process.env.CLICKHOUSE_USER ?? "oee"}:${process.env.CLICKHOUSE_PASSWORD ?? "oee"}`);
const SQL_FILE = process.env.CLICKHOUSE_REPORT ?? join(import.meta.dir, "../../clickhouse/oee_report.sql");
let report: string | null = null;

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
  report ??= await Bun.file(SQL_FILE).text();
  const q = new URLSearchParams({
    param_from: chTime(p.from), param_to: chTime(p.to), param_now: chTime(new Date().toISOString()),
    param_grain: p.grain, param_by: p.by, param_machine: String(p.machine ?? 0), param_version: String(p.version ?? 0),
    default_format: "JSONEachRow", output_format_json_quote_64bit_integers: "0",
  });
  const r = await fetch(`${URL_}/?${q}`, { method: "POST", body: report, headers: { Authorization: AUTH } });
  if (!r.ok) throw new Error(`clickhouse: ${(await r.text()).slice(0, 300)}`);
  return (await r.text()).split("\n").filter(Boolean).map((l) => {
    const x = JSON.parse(l);
    return { ...x, bucket: new Date(x.bucket.replace(" ", "T") + "Z").toISOString(), machine_id: p.by === "machine" ? x.machine_id : null };
  });
}
