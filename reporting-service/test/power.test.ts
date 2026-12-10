// Power loss judged by the EMS, never inferred from lamp data.
//
// IM-001 sits on panel MDP-MLD, SMT-001 on MDP-SMT, both fed from the utility incomer UTIL-IN.
// 1 Apr 2026 (UTC):
//   08:00  both lamps GREEN. Then the machines go silent (no power, no messages) until 09:31.
//   08:00-12:00  EMS heartbeats every 5 min for every feeder, except as below
//   09:00-09:30  UTIL-IN dead, cause UTILITY (the panels report dead, cause UNKNOWN: upstream wins)
//   09:31  both machines publish RED (restart alarm), 09:40 GREEN
//   10:00-10:20  MDP-SMT dead, cause TRIP (only SMT-001)
//   11:00  the EMS stops reporting. 11:30 IM-001 lamp OFF.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Sql } from "../src/db";
import { freshDb } from "./helpers";

let sql: Sql;
let im: number, smt: number;
const T = (hm: string) => `2026-04-01T${hm}:00Z`;

beforeAll(async () => {
  sql = await freshDb("oee_test_power");
  [{ id: im }] = await sql`select id from machine where code = 'IM-001'`;
  [{ id: smt }] = await sql`select id from machine where code = 'SMT-001'`;
  let seq = 1;
  const lamp = async (m: number, hm: string, color: string) =>
    sql`insert into lamp_event (machine_id, ts, seq, color_id) select ${m}, ${T(hm)}::timestamptz, ${seq++}, id from lamp_color where code = ${color}`;
  for (const m of [im, smt]) { await lamp(m, "08:00", "GREEN"); await lamp(m, "09:31", "RED"); await lamp(m, "09:40", "GREEN"); }
  await lamp(im, "11:30", "OFF");

  const feeders = await sql`select id, code from feeder`;
  const fid = Object.fromEntries(feeders.map((f) => [f.code, f.id]));
  const rows: { f: number; ts: string; s: number }[] = [];
  for (let t = Date.parse(T("08:00")); t < Date.parse(T("11:00")); t += 5 * 60e3) {
    for (const f of feeders) {
      let s = 1;
      const inOutage = t >= Date.parse(T("09:00")) && t < Date.parse(T("09:30"));
      const inTrip = t >= Date.parse(T("10:00")) && t < Date.parse(T("10:20"));
      if (inOutage) s = f.code === "UTIL-IN" ? 3 : 6;
      if (inTrip && f.code === "MDP-SMT") s = 4;
      rows.push({ f: f.id, ts: new Date(t).toISOString(), s });
    }
  }
  for (const r of rows)
    await sql`insert into power_event (feeder_id, ts, seq, supply_id) values (${r.f}, ${r.ts}::timestamptz, ${seq++}, ${r.s})`;
  expect(fid["UTIL-IN"]).toBeDefined();
  await sql`select rollup_lamp(${T("08:00")}::timestamptz, ${T("13:00")}::timestamptz, null, ${T("13:00")}::timestamptz)`;
}, 120_000);
afterAll(() => sql.end());

const losses = async (from: string, to: string, m: number | null, version: number | null = null) => {
  const rows = await sql`select s.code, l.time_class, l.seconds from loss_by_state(${T(from)}::timestamptz, ${T(to)}::timestamptz, ${m}::smallint, ${version}::bigint) l
                         join machine_state s on s.id = l.state_id`;
  return Object.fromEntries(rows.map((r) => [r.code, r.seconds]));
};

test("a utility outage overrides the stale green lamp, with the utility as the cause", async () => {
  // The lamp data says GREEN from 08:00 to 09:31; the EMS says no power 09:00-09:30.
  // Reports are hourly: the 09:00 hour holds the outage, the restart alarm and running again.
  expect(await losses("09:00", "10:00", im)).toEqual({ POWER_OUTAGE: 1800, BREAKDOWN: 540, RUNNING: 1260 });
  expect(await losses("09:00", "10:00", smt)).toEqual({ POWER_OUTAGE: 1800, BREAKDOWN: 540, RUNNING: 1260 });
  const [r] = await sql`select * from oee_report('hour', ${T("09:00")}::timestamptz, ${T("10:00")}::timestamptz, ${im}::smallint, 'machine')`;
  expect(r.unplanned_s).toBe(1800 + 540);   // outage + the RED restart 09:31-09:40
  expect(r.run_s).toBe(60 + 1200);           // 09:30-09:31 and 09:40-10:00
});

test("a breaker trip only affects the machines on that panel", async () => {
  expect(await losses("10:00", "11:00", smt)).toEqual({ POWER_TRIP: 1200, RUNNING: 2400 });
  expect(await losses("10:00", "11:00", im)).toEqual({ RUNNING: 3600 });
});

test("when the EMS goes quiet, the lamp decides and the time is marked as unverified, nothing is inferred", async () => {
  // Last heartbeat 10:55, valid 15 min: from 11:10 there is no EMS data.
  const cov = await sql`select supply_id, seconds from supply_coverage(${T("11:00")}::timestamptz, ${T("12:00")}::timestamptz, ${im}::smallint)`;
  expect(Object.fromEntries(cov.map((r) => [r.supply_id, r.seconds]))).toEqual({ 1: 600, 2: 3000 });
  // The lamp went OFF at 11:30 without EMS data: that is "switched off" (the lamp's meaning), not an outage.
  expect(await losses("11:00", "12:00", im)).toEqual({ RUNNING: 1800, POWER_OFF: 1800 });
});

test("raw and rollup agree with power in the picture", async () => {
  const a = await sql`select * from oee_report('hour', ${T("08:00")}::timestamptz, ${T("12:00")}::timestamptz, null, 'machine')`;
  const b = await sql`select * from oee_report_raw('hour', ${T("08:00")}::timestamptz, ${T("12:00")}::timestamptz, null, 'machine', null, ${T("13:00")}::timestamptz)`;
  const key = (r: any) => `${+r.bucket}/${r.machine_id}`;
  const bm = new Map(b.map((r) => [key(r), r]));
  for (const r of a) {
    const o = bm.get(key(r));
    expect(o).toBeDefined();
    expect(Math.abs(o!.run_s - r.run_s)).toBeLessThan(1e-6);
    expect(Math.abs(o!.unplanned_s - r.unplanned_s)).toBeLessThan(1e-6);
  }
});

test("definitions from before power data existed still give the old numbers", async () => {
  // Version 14 is the initial lamp-only set: the outage hour reads as the lamp said (running).
  expect(await losses("09:00", "10:00", im, 14)).toEqual({ RUNNING: 3060, BREAKDOWN: 540 });
});

test("the timeline shows the power loss with its cause", async () => {
  const rows = await sql`select s.code, t.s, t.e from state_timeline(${T("08:50")}::timestamptz, ${T("09:45")}::timestamptz, array[${im}]::smallint[], null, ${T("13:00")}::timestamptz) t
                         join machine_state s on s.id = t.state_id order by t.s`;
  expect(rows.map((r) => r.code)).toEqual(["RUNNING", "POWER_OUTAGE", "RUNNING", "BREAKDOWN", "RUNNING"]);
  expect(+rows[1].s).toBe(Date.parse(T("09:00")));
  expect(+rows[1].e).toBe(Date.parse(T("09:30")));
});
