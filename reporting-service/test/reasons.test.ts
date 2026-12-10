// Stop reasons: attached to the stop they name, corrections win, they never change OEE,
// and failures come out as an ISO 14224 event log.
//   IM-001, 2 Apr 2026 (UTC): 08:00 GREEN, 08:10 RED, 08:40 GREEN, 09:00 YELLOW, 09:05 GREEN
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Sql } from "../src/db";
import { loadLookups, writeBatch } from "../src/writer";
import { freshDb } from "./helpers";

let sql: Sql;
let m: number;
const T = (hm: string) => `2026-04-02T${hm}:00.000Z`;

beforeAll(async () => {
  sql = await freshDb("oee_test_reasons");
  [{ id: m }] = await sql`select id from machine where code = 'IM-001'`;
  const l = await loadLookups(sql);
  const st = (seq: number, hm: string, color: string) => ({ schema: "oee.lamp-state/1" as const, machine: "IM-001", seq, ts: T(hm), color });
  await writeBatch(sql, l, [st(1, "08:00", "GREEN"), st(2, "08:10", "RED"), st(3, "08:40", "GREEN"), st(4, "09:00", "YELLOW"), st(5, "09:05", "GREEN")], []);
  // During the breakdown the operator says "drive failure"; maintenance corrects it later to a hydraulic leak.
  const reason = (seq: number, ts: string, stop: string, code: string, failure?: object, item?: string) =>
    ({ schema: "oee.stop-reason/1" as const, machine: "IM-001", seq, ts, stop_ts: T(stop), reason: code, ...(failure ? { failure } : {}), ...(item ? { item } : {}) }) as any;
  await writeBatch(sql, l, [], [], [], [reason(10, T("08:15"), "08:10", "F-DRIVE", { mode: "BRD", mechanism: "4.0" })]);
  await writeBatch(sql, l, [], [], [], [reason(11, T("10:30"), "08:10", "F-HYD", { mode: "ELU", mechanism: "1.1", cause: "3.4" }, "Hydraulic pump")]);
  await sql`select refresh_lamp_rollup(${T("09:30")}::timestamptz)`;
}, 120_000);
afterAll(() => sql.end());

const byReason = async () => {
  const rows = await sql`select coalesce(r.code, 'NONE') code, l.seconds from loss_by_reason(${T("08:00")}::timestamptz, ${T("10:00")}::timestamptz, ${m}::smallint) l
                         left join reason_code r on r.id = l.reason_id`;
  return Object.fromEntries(rows.map((r) => [r.code, r.seconds]));
};

test("the newest reason for a stop wins, stops without one show as unassigned", async () => {
  expect(await byReason()).toEqual({ "F-HYD": 1800, NONE: 300 });
});

test("a reason never changes the OEE numbers", async () => {
  const [r] = await sql`select run_s, unplanned_s from oee_report('all', ${T("08:00")}::timestamptz, ${T("09:30")}::timestamptz, ${m}::smallint)`;
  expect(r.unplanned_s).toBe(1800 + 300);
  expect(r.run_s).toBe(600 + 1200 + 1500);
});

test("failures come out as ISO 14224 events with their duration", async () => {
  const ev = await sql`select * from failure_events(${T("08:00")}::timestamptz, ${T("10:00")}::timestamptz, ${m}::smallint)`;
  expect(ev.length).toBe(1);
  expect(ev[0].failure_mode).toBe("ELU");
  expect(ev[0].failure_mechanism).toBe("1.1");
  expect(ev[0].failure_cause).toBe("3.4");
  expect(ev[0].item).toBe("Hydraulic pump");
  expect(ev[0].duration_s).toBe(1800);
});

test("a reason given late, through the normal ingest path, lands on its stop", async () => {
  const l = await loadLookups(sql);
  await writeBatch(sql, l, [], [], [], [{ schema: "oee.stop-reason/1", machine: "IM-001", seq: 12, ts: T("11:00"), stop_ts: T("09:00"), reason: "M-JAM" } as any]);
  await sql`select refresh_lamp_rollup(${T("11:05")}::timestamptz)`;
  expect(await byReason()).toEqual({ "F-HYD": 1800, "M-JAM": 300 });
});

test("unknown reason codes and ISO codes outside the standard are refused", async () => {
  const { parseMessage } = await import("../src/contract");
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  const subj = "oee.v1.sg01.moulding.im-l1.IM-001.reason";
  const base = { schema: "oee.stop-reason/1", machine: "IM-001", seq: 1, ts: T("11:00"), stop_ts: T("09:00"), reason: "F-HYD" };
  expect(parseMessage(subj, enc(base)).ok).toBe(true);
  const bad = parseMessage(subj, enc({ ...base, failure: { mode: "XYZ", mechanism: "1.1" } }));
  expect(bad.ok ? "ok" : bad.reason).toBe("schema");
  const late = parseMessage(subj, enc({ ...base, stop_ts: T("12:00") }));
  expect(late.ok ? "ok" : late.reason).toBe("schema");
});

test("a reason a few seconds off the gateway's timestamp still finds its stop", async () => {
  const l = await loadLookups(sql);
  await writeBatch(sql, l, [], [], [], [{ schema: "oee.stop-reason/1", machine: "IM-001", seq: 13, ts: T("11:10"),
    stop_ts: "2026-04-02T08:59:57.000Z", reason: "M-PICK" } as any]);
  await sql`select refresh_lamp_rollup(${T("11:15")}::timestamptz)`;
  expect(await byReason()).toEqual({ "F-HYD": 1800, "M-PICK": 300 });
});
