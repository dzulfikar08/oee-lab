// At-least-once delivery: the same message twice must be stored once. Late events must
// land correctly even when the raw and rollup chunks are already compressed.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Sql } from "../src/db";
import { parseMessage, type LampState, type PartCount } from "../src/contract";
import { loadLookups, writeBatch, type Lookups } from "../src/writer";
import { freshDb } from "./helpers";

let sql: Sql;
let l: Lookups;
const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const SUBJ = "oee.v1.sg01.moulding.im-l1.IM-001.state";
const state = (seq: number, ts: string, color: string): LampState => ({ schema: "oee.lamp-state/1", machine: "IM-001", seq, ts, color, product: "P-101" });
const count = (seq: number, ts: string, good: number): PartCount => ({ schema: "oee.part-count/1", machine: "IM-001", seq, ts, window_s: 300, product: "P-101", good, reject: 1 });

beforeAll(async () => {
  sql = await freshDb("oee_test_ingest");
  l = await loadLookups(sql);
}, 120_000);
afterAll(() => sql.end());

test("a redelivered batch is a no-op", async () => {
  const s = [state(1, "2026-02-02T00:00:00Z", "GREEN"), state(2, "2026-02-02T00:30:00Z", "RED")];
  const c = [count(3, "2026-02-02T00:00:00Z", 10)];
  const a = await writeBatch(sql, l, s, c);
  expect(a.states.length).toBe(2);
  expect(a.counts).toBe(1);
  const b = await writeBatch(sql, l, s, c);
  expect(b.states.length).toBe(0);
  expect(b.stateDuplicates).toBe(2);
  expect(b.countDuplicates).toBe(1);
  // The same message twice in one batch is also stored once.
  const d = await writeBatch(sql, l, [state(9, "2026-02-02T01:00:00Z", "GREEN"), state(9, "2026-02-02T01:00:00Z", "GREEN")], []);
  expect(d.states.length).toBe(1);
  const [{ n }] = await sql`select count(*)::int n from lamp_event`;
  expect(n).toBe(3);
});

test("the contract is enforced before anything is written", () => {
  const ok = parseMessage(SUBJ, enc(state(1, "2026-02-02T00:00:00Z", "GREEN")));
  expect(ok.ok).toBe(true);
  const bad = (subject: string, body: unknown) => {
    const r = parseMessage(subject, enc(body));
    return r.ok ? "ok" : r.reason;
  };
  expect(bad(SUBJ, { ...state(1, "2026-02-02T00:00:00Z", "GREEN"), color: "PURPLE" })).toBe("schema");
  expect(bad(SUBJ, { ...state(1, "2026-02-02T00:00:00Z", "GREEN"), extra: 1 })).toBe("schema");
  expect(bad(SUBJ, { ...state(1, "2026-02-02T00:00:00Z", "GREEN"), machine: "IM-002" })).toBe("topic_mismatch");
  expect(bad("oee.v1.sg01.x.IM-001.state", state(1, "2026-02-02T00:00:00Z", "GREEN"))).toBe("bad_subject");
  // the server's partition token (nats/nats.conf) is accepted; the machine check still applies
  expect(bad("oee.3.v1.sg01.moulding.im-l1.IM-001.state", state(1, "2026-02-02T00:00:00Z", "GREEN"))).toBe("ok");
  expect(bad("oee.3.v1.sg01.moulding.im-l1.IM-002.state", state(1, "2026-02-02T00:00:00Z", "GREEN"))).toBe("topic_mismatch");
  expect(bad(SUBJ, state(1, new Date(Date.now() + 3600e3).toISOString(), "GREEN"))).toBe("future_ts");
  const raw = parseMessage(SUBJ, new TextEncoder().encode("not json"));
  expect(raw.ok ? "ok" : raw.reason).toBe("bad_json");
});

test("a late event lands in compressed chunks and the rollup follows", async () => {
  await sql`select rollup_lamp('2026-02-02', '2026-02-03', null, '2026-02-03')`;
  await sql`select compress_chunk(c) from show_chunks('lamp_event') c`;
  await sql`select compress_chunk(c) from show_chunks('lamp_hourly') c`;
  const before = await sql`select color_id, seconds from lamp_hourly where hour = '2026-02-02T00:00:00Z' order by color_id`;
  expect(before.map((r) => [r.color_id, r.seconds])).toEqual([
    [1, 1800],
    [3, 1800],
  ]);
  // A message that arrives days late: the lamp went yellow at 00:45.
  const r = await writeBatch(sql, l, [state(4, "2026-02-02T00:45:00Z", "YELLOW")], []);
  expect(r.states.length).toBe(1);
  const [dirty] = await sql`select hour from rollup_dirty`;
  expect(+dirty.hour).toBe(Date.parse("2026-02-02T00:00:00Z"));
  await sql`select refresh_lamp_rollup('2026-02-03')`;
  const after = await sql`select color_id, seconds from lamp_hourly where hour = '2026-02-02T00:00:00Z' order by color_id`;
  expect(after.map((x) => [x.color_id, x.seconds])).toEqual([
    [1, 1800],
    [2, 900],
    [3, 900],
  ]);
});

test("layouts are validated before they are saved", async () => {
  const { checkLayout, defaultLayout } = await import("../src/layout");
  const doc = await defaultLayout(sql);
  expect(doc.machines.length).toBe(200);
  expect(await checkLayout(sql, doc)).toBeNull();
  expect(await checkLayout(sql, { ...doc, machines: [doc.machines[0], doc.machines[0]] })).toMatch(/twice/);
  expect(await checkLayout(sql, { ...doc, machines: [{ ...doc.machines[0], machine_id: 9999 }] })).toMatch(/does not exist/);
  expect(await checkLayout(sql, { ...doc, width: 5 })).toMatch(/width/);
  expect(await checkLayout(sql, { ...doc, extra: 1 })).toMatch(/additional/);
});

test("rework is its own quantity and a quality loss (ISO 22400: quality = GQ / PQ)", async () => {
  // One window: 90 good, 4 scrap, 6 rework => PQ 100, quality 0.90, scrap ratio 0.04, rework ratio 0.06
  const r = await writeBatch(
    sql,
    l,
    [],
    [{ schema: "oee.part-count/1", machine: "IM-002", seq: 1, ts: "2026-03-05T01:00:00Z", window_s: 300, product: "P-101", good: 90, reject: 4, rework: 6 } as PartCount],
  );
  expect(r.countRows).toEqual([{ machine_id: (await sql`select id from machine where code = 'IM-002'`)[0].id, ts: new Date("2026-03-05T01:00:00Z"), good: 90, reject: 4, rework: 6 }]);
  // a v1 message without rework still works (the field is optional)
  await writeBatch(sql, l, [], [{ schema: "oee.part-count/1", machine: "IM-002", seq: 2, ts: "2026-03-05T01:05:00Z", window_s: 300, product: "P-101", good: 10, reject: 0 } as PartCount]);
  await sql`insert into lamp_event (machine_id, ts, seq, color_id) select id, '2026-03-05T01:00:00Z', 1, 1 from machine where code = 'IM-002'`;
  await sql`select rollup_lamp('2026-03-05T01:00:00Z', '2026-03-05T02:00:00Z', null, '2026-03-05T02:00:00Z')`;
  await sql`call refresh_continuous_aggregate('part_count_hourly', '2026-03-05', '2026-03-06')`;
  const [row] = await sql`select good, reject, rework, quality from oee_report('hour', '2026-03-05T01:00:00Z', '2026-03-05T02:00:00Z',
                            (select id from machine where code = 'IM-002'), 'plant')`;
  expect([row.good, row.reject, row.rework]).toEqual([100, 4, 6]);
  expect(row.quality).toBeCloseTo(100 / 110, 12);
});
