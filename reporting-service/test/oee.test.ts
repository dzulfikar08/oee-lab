// Hand-checked example: one machine, morning shift 06:00-14:00 (Singapore time), ideal cycle 30 s.
//
//   06:00 GREEN  07:30 RED  08:00 GREEN  10:00 YELLOW  10:15 GREEN  12:00 WHITE  13:00 GREEN  14:00 OFF
//
//   GREEN  90 + 120 + 105 + 60 = 375 min = 22 500 s   run
//   RED    30 min = 1 800 s                            breakdown
//   YELLOW 15 min =   900 s                            minor stop
//   WHITE  60 min = 3 600 s                            "idle" (v1) / "no order" (later)
//   Parts: 7 hours x (98 good + 2 reject) = 686 good, 14 reject, 700 total
//
// Definitions v1 (WHITE = idle, an unplanned stop):
//   planned = 480 min, A = 375/480 = 0.78125, P = 700*30/22500 = 0.93333, Q = 686/700 = 0.98
//   OEE = 0.714583 (= 686*30/28800)
// After WHITE = no order (a planned stop):
//   planned = 420 min, A = 375/420 = 0.892857, OEE = 686*30/25200 = 0.816667
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Sql } from "../src/db";
import { freshDb, near } from "./helpers";

let sql: Sql;
let mid: number;
const SHIFT = { from: "2026-03-02T06:00:00+08:00", to: "2026-03-02T14:00:00+08:00" };

const report = async (grain: string, version: number | null = null, raw = false) => {
  const fn = raw ? sql`oee_report_raw` : sql`oee_report`;
  const rows = await sql`select * from ${fn}(${grain}, ${SHIFT.from}::timestamptz, ${SHIFT.to}::timestamptz,
                                                ${mid}::int, 'machine', ${version}::bigint)`;
  return rows;
};
const one = async (version: number | null = null, raw = false) => {
  const rows = await report("shift", version, raw);
  expect(rows.length).toBe(1);
  return rows[0];
};
const version = async () => (await sql`select current_definition_version() v`)[0].v as number;

beforeAll(async () => {
  sql = await freshDb("oee_test_formula");
  // An id above 32,767 (smallint until migration 014), so the example also proves ids are integer.
  await sql`select setval('machine_id_seq', 40000)`;
  [{ id: mid }] = await sql`insert into machine (line_id, code, name) values (1, 'HC-001', 'Hand check') returning id`;
  await sql`insert into machine_product select ${mid}, id, 30 from product where code = 'P-101'`;
  const ev = [["06:00", "GREEN"], ["07:30", "RED"], ["08:00", "GREEN"], ["10:00", "YELLOW"],
              ["10:15", "GREEN"], ["12:00", "WHITE"], ["13:00", "GREEN"], ["14:00", "OFF"]];
  let seq = 1;
  for (const [t, c] of ev) {
    await sql`insert into lamp_event (machine_id, ts, seq, color_id)
              select ${mid}, ${`2026-03-02T${t}:00+08:00`}::timestamptz, ${seq++}, id from lamp_color where code = ${c}`;
  }
  for (const h of ["06", "07", "08", "09", "10", "11", "13"]) {
    await sql`insert into part_count (machine_id, ts, seq, product_id, window_s, good, reject)
              select ${mid}, ${`2026-03-02T${h}:00:00+08:00`}::timestamptz, ${seq++}, id, 3600, 98, 2 from product where code = 'P-101'`;
  }
  await sql`select rollup_lamp('2026-03-01', '2026-03-03', array[${mid}]::int[], '2026-03-03')`;
  await sql`call refresh_continuous_aggregate('part_count_hourly', '2026-03-01', '2026-03-03')`;
}, 120_000);
afterAll(() => sql.end());

describe("OEE formula", () => {
  test("oee_metrics: plain case", async () => {
    const [r] = await sql`select * from oee_metrics(22500, 6300, 21000, 686, 14)`;
    expect(near(r.availability, 0.78125)).toBe(true);
    expect(near(r.performance, 21000 / 22500)).toBe(true);
    expect(near(r.quality, 0.98)).toBe(true);
    expect(near(r.oee, 0.78125 * (21000 / 22500) * 0.98)).toBe(true);
  });

  test("oee_metrics: edge cases", async () => {
    const [noTime] = await sql`select * from oee_metrics(0, 0, 0, 0, 0)`;
    expect(noTime.oee).toBeNull();               // no planned time: OEE is undefined, not 0
    const [allDown] = await sql`select * from oee_metrics(0, 3600, 0, 0, 0)`;
    expect(allDown.availability).toBe(0);
    expect(allDown.oee).toBe(0);
    const [noParts] = await sql`select * from oee_metrics(3600, 0, 0, 0, 0)`;
    expect(noParts.performance).toBe(0);
    expect(noParts.quality).toBeNull();
    expect(noParts.oee).toBe(0);
  });

  test("hand-checked shift matches the numbers worked out above", async () => {
    const r = await one();
    expect(r.run_s).toBe(22500);
    expect(r.unplanned_s).toBe(1800 + 900 + 3600);
    expect(r.planned_stop_s).toBe(0);
    expect(r.good).toBe(686);
    expect(r.reject).toBe(14);
    expect(r.ideal_s).toBe(21000);
    expect(near(r.availability, 0.78125)).toBe(true);
    expect(near(r.performance, 0.933333333333, 1e-9)).toBe(true);
    expect(near(r.quality, 0.98)).toBe(true);
    expect(near(r.oee, (686 * 30) / 28800)).toBe(true);
  });

  test("rollups and raw events give the same answer", async () => {
    for (const grain of ["hour", "shift", "day", "week"]) {
      const a = await report(grain);
      const b = await report(grain, null, true);
      expect(b.length).toBe(a.length);
      a.forEach((r, i) => {
        expect(+b[i].bucket).toBe(+r.bucket);
        for (const k of ["run_s", "unplanned_s", "ideal_s", "good", "reject"]) expect(near(b[i][k], r[k], 1e-6)).toBe(true);
      });
    }
  });

  test("hourly buckets never hold more than an hour", async () => {
    // The lamp stays OFF after 14:00 until the end of the rollup window, so 26 full hours.
    const rows = await sql`select hour, sum(seconds) s from lamp_hourly where machine_id = ${mid} group by hour`;
    expect(rows.length).toBe(26);
    for (const r of rows) expect(r.s).toBe(3600);
  });

  test("plant view sums components before applying the formula", async () => {
    const [plant] = await sql`select * from oee_report('shift', ${SHIFT.from}::timestamptz, ${SHIFT.to}::timestamptz, ${mid}::int, 'plant')`;
    const m = await one();
    expect(near(plant.oee, m.oee)).toBe(true);
  });
});

describe("definition versioning", () => {
  test("a change effective after the shift does not touch the shift", async () => {
    const v1 = await version();
    const before = await one();
    await sql`insert into color_state_map (color_id, state_id, valid_from, recorded_by, reason)
              values (5, 6, '2026-03-03T06:00:00+08:00', 'test', 'WHITE means no order from 3 March')`;
    expect(await version()).toBe(v1 + 1);
    const after = await one();
    expect(after.oee).toBe(before.oee);
    expect(after.availability).toBe(before.availability);
  });

  test("a backdated change restates the shift, but the old version still gives the old numbers", async () => {
    const old = await version();
    await sql`insert into color_state_map (color_id, state_id, valid_from, recorded_by, reason)
              values (5, 6, '2026-03-01T06:00:00+08:00', 'test', 'Restatement: WHITE meant no order all along')`;
    const latest = await one();
    expect(near(latest.availability, 22500 / 25200)).toBe(true);
    expect(near(latest.oee, (686 * 30) / 25200)).toBe(true);
    expect(latest.planned_stop_s).toBe(3600);

    const asBefore = await one(old);
    expect(near(asBefore.availability, 0.78125)).toBe(true);
    expect(near(asBefore.oee, (686 * 30) / 28800)).toBe(true);

    const raw = await one(null, true);           // raw path applies the same definitions
    expect(near(raw.oee, latest.oee)).toBe(true);
  });

  test("an OEE rule change (no order counts as a loss again) is also just a row", async () => {
    await sql`insert into state_oee_rule (state_id, time_class, valid_from, recorded_by, reason)
              select id, 'unplanned_stop', '2026-03-01T06:00:00+08:00', 'test', 'No order counts against OEE'
              from machine_state where code = 'NO_ORDER'`;
    const r = await one();
    expect(near(r.availability, 0.78125)).toBe(true);
  });

  test("raw data was never touched", async () => {
    const [{ n }] = await sql`select count(*)::int n from lamp_event where machine_id = ${mid}`;
    expect(n).toBe(8);
  });

  test("definitions and raw events are append-only", async () => {
    // bun-types declare rejects.toThrow() as void, but it returns a promise that must be
    // awaited (else the test ends before the assertion runs). Same below.
    // eslint-disable-next-line @typescript-eslint/await-thenable -- see above
    await expect(sql`update color_state_map set state_id = 1 where color_id = 5`).rejects.toThrow(/append-only/);
    // eslint-disable-next-line @typescript-eslint/await-thenable -- see above
    await expect(sql`delete from state_oee_rule`).rejects.toThrow(/append-only/);
    // eslint-disable-next-line @typescript-eslint/await-thenable -- see above
    await expect(sql`update lamp_event set color_id = 1 where machine_id = ${mid}`).rejects.toThrow(/append-only/);
  });

  test("valid_from must be on the hour (the rollups are hourly)", async () => {
    // eslint-disable-next-line @typescript-eslint/await-thenable -- see above
    await expect(sql`insert into color_state_map (color_id, state_id, valid_from, recorded_by, reason)
               values (5, 6, '2026-03-04T06:30:00+08:00', 'test', 'half past')`).rejects.toThrow(/check constraint/);
  });
});
