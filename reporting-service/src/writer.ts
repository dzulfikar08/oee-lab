// Writes validated contract messages to the raw hypertables in one transaction.
// Idempotent: the primary key (machine_id, ts, seq) drops redeliveries.
import type { Sql } from "./db";
import type { LampState, PartCount } from "./contract";

export type Lookups = {
  machine: Map<string, number>;
  color: Map<string, number>;
  product: Map<string, number>;
};

export async function loadLookups(sql: Sql): Promise<Lookups> {
  const [m, c, p] = await Promise.all([
    sql<{ id: number; code: string }[]>`select id, code from machine`,
    sql<{ id: number; code: string }[]>`select id, code from lamp_color`,
    sql<{ id: number; code: string }[]>`select id, code from product`,
  ]);
  const map = (rows: { id: number; code: string }[]) => new Map(rows.map((r) => [r.code, r.id]));
  return { machine: map(m), color: map(c), product: map(p) };
}

export type InsertedState = { machine_id: number; ts: Date; seq: number; color_id: number; product_id: number | null };

export type WriteResult = {
  states: InsertedState[];      // only rows that were new (duplicates are not returned)
  stateDuplicates: number;
  counts: number;
  countDuplicates: number;
  oldestCount: number | null;   // ms; late counts need their hours re-aggregated
};

// Resolves codes to IDs. Returns an error string for a message that can never be written.
export function resolve(l: Lookups, kind: "state" | "count", msg: LampState | PartCount): string | null {
  if (!l.machine.has(msg.machine)) return `unknown machine ${msg.machine}`;
  if (kind === "state" && !l.color.has((msg as LampState).color)) return `unknown colour ${(msg as LampState).color}`;
  if (msg.product && !l.product.has(msg.product)) return `unknown product ${msg.product}`;
  return null;
}

export async function writeBatch(sql: Sql, l: Lookups, states: LampState[], counts: PartCount[]): Promise<WriteResult> {
  const s = states.map((m) => ({
    machine_id: l.machine.get(m.machine), ts: m.ts, seq: m.seq,
    color_id: l.color.get(m.color), product_id: m.product ? l.product.get(m.product) : null,
  }));
  const c = counts.map((m) => ({
    machine_id: l.machine.get(m.machine), ts: m.ts, seq: m.seq, product_id: l.product.get(m.product),
    window_s: m.window_s, good: m.good, reject: m.reject,
  }));
  // One round trip: insert both, mark the touched hours dirty for the lamp rollup.
  const rows = await sql<{ k: string; machine_id: number; ts: Date; seq: number; color_id: number; product_id: number | null }[]>`
    with s as (
      insert into lamp_event (machine_id, ts, seq, color_id, product_id)
      select * from jsonb_to_recordset(${sql.json(s)}::jsonb)
        as x(machine_id smallint, ts timestamptz, seq bigint, color_id smallint, product_id smallint)
      on conflict do nothing
      returning machine_id, ts, seq, color_id, product_id
    ),
    c as (
      insert into part_count (machine_id, ts, seq, product_id, window_s, good, reject)
      select * from jsonb_to_recordset(${sql.json(c)}::jsonb)
        as x(machine_id smallint, ts timestamptz, seq bigint, product_id smallint, window_s int, good int, reject int)
      on conflict do nothing
      returning 1
    ),
    d as (
      insert into rollup_dirty (machine_id, hour)
      select distinct machine_id, date_bin('1 hour', ts, '2000-01-01') from s
      on conflict do nothing
    )
    select 's' as k, machine_id, ts, seq, color_id, product_id from s
    union all
    select 'c', count(*)::int, null, null, null, null from c`;
  const inserted = rows.filter((r) => r.k === "s").map(({ k, ...r }) => r);
  const countRows = rows.find((r) => r.k === "c")?.machine_id ?? 0;
  return {
    states: inserted,
    stateDuplicates: states.length - inserted.length,
    counts: countRows,
    countDuplicates: counts.length - countRows,
    oldestCount: counts.length ? Math.min(...counts.map((m) => Date.parse(m.ts))) : null,
  };
}
