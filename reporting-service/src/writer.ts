// Writes validated contract messages to the raw hypertables in one transaction.
// Idempotent: the primary key (machine_id, ts, seq) drops redeliveries.
import type { Sql } from "./db";
import type { LampState, PartCount, PowerState, StopReason } from "./contract";

export type Lookups = {
  reason: Map<string, number>;
  feeder: Map<string, number>;
  machine: Map<string, number>;
  color: Map<string, number>;
  product: Map<string, number>;
};

export async function loadLookups(sql: Sql): Promise<Lookups> {
  const [r, f, m, c, p] = await Promise.all([
    sql<{ id: number; code: string }[]>`select id, code from reason_code`,
    sql<{ id: number; code: string }[]>`select id, code from feeder`,
    sql<{ id: number; code: string }[]>`select id, code from machine`,
    sql<{ id: number; code: string }[]>`select id, code from lamp_color`,
    sql<{ id: number; code: string }[]>`select id, code from product`,
  ]);
  const map = (rows: { id: number; code: string }[]) => new Map(rows.map((r) => [r.code, r.id]));
  return { reason: map(r), feeder: map(f), machine: map(m), color: map(c), product: map(p) };
}

export type InsertedCount = { machine_id: number; ts: Date; good: number; reject: number; rework: number };
export type InsertedReason = { machine_id: number; stop_ts: Date; reason_id: number };
export type InsertedPower = { feeder_id: number; ts: Date; seq: number; supply_id: number };
export type InsertedState = { machine_id: number; ts: Date; seq: number; color_id: number; product_id: number | null };

export type WriteResult = {
  states: InsertedState[]; // only rows that were new (duplicates are not returned)
  powers: InsertedPower[];
  reasons: InsertedReason[];
  countRows: InsertedCount[];
  stateDuplicates: number;
  counts: number;
  countDuplicates: number;
  oldestCount: number | null; // ms; late counts need their hours re-aggregated
};

// Resolves codes to IDs. Returns an error string for a message that can never be written.
export function resolve(l: Lookups, kind: "state" | "count" | "power" | "reason", msg: LampState | PartCount | PowerState | StopReason): string | null {
  if (kind === "power") return l.feeder.has((msg as PowerState).feeder) ? null : `unknown feeder ${(msg as PowerState).feeder}`;
  if (kind === "reason") {
    const r = msg as StopReason;
    if (!l.machine.has(r.machine)) return `unknown machine ${r.machine}`;
    return l.reason.has(r.reason) ? null : `unknown reason ${r.reason}`;
  }
  msg = msg as LampState | PartCount;
  if (!l.machine.has(msg.machine)) return `unknown machine ${msg.machine}`;
  if (kind === "state" && !l.color.has((msg as LampState).color)) return `unknown colour ${(msg as LampState).color}`;
  if (msg.product && !l.product.has(msg.product)) return `unknown product ${msg.product}`;
  return null;
}

const SUPPLY = { UTILITY: 3, TRIP: 4, ISOLATED: 5, UNKNOWN: 6 } as const;

// A message as the row it becomes: the one mapping from the contract to ids, used by the writer
// here and by the live path (livepath.ts), which shows a change before it is written.
export const stateRow = (l: Lookups, m: LampState): InsertedState => ({
  machine_id: l.machine.get(m.machine)!,
  ts: new Date(m.ts),
  seq: m.seq,
  color_id: l.color.get(m.color)!,
  product_id: m.product ? l.product.get(m.product)! : null,
});
export const powerRow = (l: Lookups, m: PowerState): InsertedPower => ({
  feeder_id: l.feeder.get(m.feeder)!,
  ts: new Date(m.ts),
  seq: m.seq,
  supply_id: m.energized ? 1 : SUPPLY[m.cause ?? "UNKNOWN"],
});
export const reasonRow = (l: Lookups, m: StopReason): InsertedReason => ({
  machine_id: l.machine.get(m.machine)!,
  stop_ts: new Date(m.stop_ts),
  reason_id: l.reason.get(m.reason)!,
});

export async function writeBatch(sql: Sql, l: Lookups, states: LampState[], counts: PartCount[], powers: PowerState[] = [], reasons: StopReason[] = []): Promise<WriteResult> {
  const rs = reasons.map((m) => ({
    ...reasonRow(l, m),
    stop_ts: m.stop_ts,
    ts: m.ts,
    seq: m.seq,
    failure_mode: m.failure?.mode ?? null,
    failure_mechanism: m.failure?.mechanism ?? null,
    failure_cause: m.failure?.cause ?? null,
    item: m.item ?? null,
    note: m.note ?? null,
  }));
  const pw = powers.map((m) => ({ ...powerRow(l, m), ts: m.ts, voltage_v: m.voltage_v ?? null }));
  const s = states.map((m) => ({ ...stateRow(l, m), ts: m.ts }));
  const c = counts.map((m) => ({
    machine_id: l.machine.get(m.machine),
    ts: m.ts,
    seq: m.seq,
    product_id: l.product.get(m.product),
    window_s: m.window_s,
    good: m.good,
    reject: m.reject,
    rework: m.rework ?? 0,
  }));
  // One round trip: insert both, mark the touched hours dirty for the lamp rollup.
  const rows = await sql<{ k: string; machine_id: number; ts: Date; seq: number; color_id: number; product_id: number | null }[]>`
    with p as (
      insert into power_event (feeder_id, ts, seq, supply_id, voltage_v)
      select * from jsonb_to_recordset(${sql.json(pw)}::jsonb)
        as x(feeder_id integer, ts timestamptz, seq bigint, supply_id smallint, voltage_v real)
      on conflict do nothing
      returning feeder_id, ts, seq, supply_id
    ),
    r as (
      insert into stop_reason (machine_id, stop_ts, ts, seq, reason_id, failure_mode, failure_mechanism, failure_cause, item, note)
      select * from jsonb_to_recordset(${sql.json(rs)}::jsonb)
        as x(machine_id integer, stop_ts timestamptz, ts timestamptz, seq bigint, reason_id integer,
             failure_mode text, failure_mechanism text, failure_cause text, item text, note text)
      on conflict do nothing
      returning machine_id, stop_ts, reason_id
    ),
    s as (
      insert into lamp_event (machine_id, ts, seq, color_id, product_id)
      select * from jsonb_to_recordset(${sql.json(s)}::jsonb)
        as x(machine_id integer, ts timestamptz, seq bigint, color_id smallint, product_id integer)
      on conflict do nothing
      returning machine_id, ts, seq, color_id, product_id
    ),
    c as (
      insert into part_count (machine_id, ts, seq, product_id, window_s, good, reject, rework)
      select * from jsonb_to_recordset(${sql.json(c)}::jsonb)
        as x(machine_id integer, ts timestamptz, seq bigint, product_id integer, window_s int, good int, reject int, rework int)
      on conflict do nothing
      returning machine_id, ts, good, reject, rework
    ),
    -- Sorted, so parallel writers take the dirty-hour keys in the same order (no deadlock).
    d as (
      insert into rollup_dirty (machine_id, hour)
      select * from (
      select distinct machine_id, date_bin('1 hour', ts, '2000-01-01') from s
      union
      -- a power report touches every machine fed from that feeder or below it
      select distinct m.id, date_bin('1 hour', p.ts, '2000-01-01')
      from p join feeder_chain() c on c.member = p.feeder_id join machine m on m.feeder_id = c.leaf
      union
      -- a reason changes the stop it names (which may have started a little earlier)
      select distinct machine_id, date_bin('1 hour', stop_ts - interval '5 seconds', '2000-01-01') from r
      ) u order by 1, 2
      on conflict do nothing
    )
    select 's' as k, machine_id, ts, seq, color_id, product_id from s
    union all
    -- each new count row comes back, for the live count board (good, reject, rework in the spare columns)
    select 'c', machine_id, ts, good, reject, rework from c
    union all
    select 'p', feeder_id, ts, seq, supply_id, null from p
    union all
    select 'r', machine_id, stop_ts, null, reason_id, null from r`;
  const inserted = rows.filter((r) => r.k === "s").map(({ k, ...r }) => r);
  const insertedReasons = rows.filter((r) => r.k === "r").map((r) => ({ machine_id: r.machine_id, stop_ts: r.ts, reason_id: r.color_id }));
  const insertedPower = rows.filter((r) => r.k === "p").map((r) => ({ feeder_id: r.machine_id, ts: r.ts, seq: Number(r.seq), supply_id: r.color_id }));
  const countRowsList = rows
    .filter((r) => r.k === "c")
    .map((r) => ({
      machine_id: r.machine_id,
      ts: r.ts,
      good: Number(r.seq),
      reject: r.color_id,
      rework: Number(r.product_id ?? 0),
    }));
  const countRows = countRowsList.length;
  return {
    states: inserted,
    powers: insertedPower,
    reasons: insertedReasons,
    countRows: countRowsList,
    stateDuplicates: states.length - inserted.length,
    counts: countRows,
    countDuplicates: counts.length - countRows + (powers.length - insertedPower.length) + (reasons.length - insertedReasons.length),
    oldestCount: counts.length ? Math.min(...counts.map((m) => Date.parse(m.ts))) : null,
  };
}
