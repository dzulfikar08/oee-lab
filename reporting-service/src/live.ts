// Live fan-out. The ingest publishes each committed lamp state to oee.live.v1.<site>.<machine>.
// OEE_LIVE keeps the last message per machine, so this ordered consumer starts with a
// full snapshot and then follows changes. Every dashboard connection is served from
// this in-memory map: no database query and no polling per client.
import { jetstream, DeliverPolicy } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Sql } from "./db";
import type { InsertedState, InsertedPower, InsertedReason, InsertedCount } from "./writer";
import { STREAMS, SUBJECTS } from "./bus";

const L = SUBJECTS.live;   // oee.live.v1.<site>

export type LiveState = {
  machine_id: number; machine: string; color_id: number; product_id: number | null;
  ts: string; seq: number; committed_at: string;
};
export type LivePower = { feeder_id: number; feeder: string; supply_id: number; ts: string; seq: number };
// Running totals of the current shift, per machine (ISO 22400: good GQ, scrap SQ, rework RQ).
export type LiveCount = { machine_id: number; shift_start: string; good: number; reject: number; rework: number };
export type LiveReason = { machine_id: number; stop_ts: string; reason_id: number };
type Listener = (event: string, data: unknown) => void;

export class LiveHub {
  readonly states = new Map<number, LiveState>();
  readonly power = new Map<number, LivePower>();   // last EMS report per feeder
  readonly reasons = new Map<number, LiveReason>(); // newest reason per machine (for its latest stop)
  readonly counts = new Map<number, LiveCount>();   // current shift totals
  shift = { start: "", end: "" };
  private countDirty = new Set<number>();
  private listeners = new Set<Listener>();

  subscribe(l: Listener) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  get clients() { return this.listeners.size; }

  broadcast(event: string, data: unknown) {
    for (const l of this.listeners) l(event, data);
  }

  private apply(s: LiveState): boolean {
    const cur = this.states.get(s.machine_id);
    if (cur && (cur.ts > s.ts || (cur.ts === s.ts && cur.seq >= s.seq))) return false;   // stale
    this.states.set(s.machine_id, s);
    return true;
  }

  private applyPower(p: LivePower): boolean {
    const cur = this.power.get(p.feeder_id);
    if (cur && (cur.ts > p.ts || (cur.ts === p.ts && cur.seq >= p.seq))) return false;
    this.power.set(p.feeder_id, p);
    return true;
  }

  // The current shift and its totals so far, from the database. Called at start and at every shift change.
  async seedCounts(sql: Sql) {
    const [cal] = await sql`select to_json(shift_start)#>>'{}' s, to_json(shift_start + interval '8 hours')#>>'{}' e
                            from calendar_hour where hour = date_bin('1 hour', now(), '2000-01-01')`;
    if (!cal) return;
    if (cal.s === this.shift.start) return;
    this.shift = { start: cal.s, end: cal.e };
    this.counts.clear();
    const rows = await sql<{ machine_id: number; good: number; reject: number; rework: number }[]>`
      select machine_id, sum(good)::int good, sum(reject)::int reject, sum(rework)::int rework
      from part_count where ts >= ${cal.s}::timestamptz and ts < ${cal.e}::timestamptz group by 1`;
    for (const r of rows) this.counts.set(r.machine_id, { ...r, shift_start: cal.s });
    this.broadcast("counts-snapshot", { shift_start: cal.s, shift_end: cal.e, items: [...this.counts.values()] });
  }

  addCounts(rows: InsertedCount[]) {
    if (!this.shift.start) return;
    const a = Date.parse(this.shift.start), b = Date.parse(this.shift.end);
    for (const r of rows) {
      const t = new Date(r.ts).getTime();
      if (t < a || t >= b) continue;   // late counts for an earlier shift go to the reports only
      const c = this.counts.get(r.machine_id) ?? { machine_id: r.machine_id, shift_start: this.shift.start, good: 0, reject: 0, rework: 0 };
      c.good += r.good; c.reject += r.reject; c.rework += r.rework;
      this.counts.set(r.machine_id, c);
      this.countDirty.add(r.machine_id);
    }
  }

  // Changed totals go out at most once a second, as one event.
  flushCounts(nc: NatsConnection, codes: Map<number, string>) {
    if (!this.countDirty.size) return;
    for (const id of this.countDirty) {
      const c = this.counts.get(id);
      if (c) nc.publish(`${L}.count.${codes.get(id)}`, JSON.stringify(c));
    }
    this.countDirty.clear();
  }

  // Machines that have not published since the live stream was created: take their last state from the database.
  async seedFromDb(sql: Sql) {
    const pw = await sql<LivePower[]>`
      select f.id feeder_id, f.code feeder, e.supply_id, to_json(e.ts)#>>'{}' ts, e.seq
      from feeder f cross join lateral (select * from power_event e where e.feeder_id = f.id order by ts desc, seq desc limit 1) e`;
    for (const p of pw) this.applyPower(p);
    const rows = await sql<LiveState[]>`
      select m.id machine_id, m.code machine, e.color_id, e.product_id,
             to_json(e.ts)#>>'{}' ts, e.seq, to_json(e.received_at)#>>'{}' committed_at
      from machine m
      cross join lateral (select * from lamp_event e where e.machine_id = m.id order by ts desc, seq desc limit 1) e`;
    for (const r of rows) this.apply(r);
  }

  async follow(nc: NatsConnection) {
    const js = jetstream(nc);
    const c = await js.consumers.get(STREAMS.live.name, {
      filter_subjects: [`${L}.>`],
      deliver_policy: DeliverPolicy.LastPerSubject,
    });
    const msgs = await c.consume();
    // count totals reach the browsers batched, once a second
    const pendingCounts = new Map<number, LiveCount>();
    setInterval(() => {
      if (!pendingCounts.size) return;
      this.broadcast("counts", [...pendingCounts.values()]);
      pendingCounts.clear();
    }, 1000);
    (async () => {
      for await (const m of msgs) {
        if (m.subject.startsWith(`${L}.count.`)) {
          const c = m.json<LiveCount>();
          if (c.shift_start !== this.shift.start) continue;   // an earlier shift
          this.counts.set(c.machine_id, c);
          pendingCounts.set(c.machine_id, c);
          continue;
        }
        if (m.subject.startsWith(`${L}.reason.`)) {
          const r = m.json<LiveReason>();
          const cur = this.reasons.get(r.machine_id);
          if (!cur || cur.stop_ts <= r.stop_ts) { this.reasons.set(r.machine_id, r); this.broadcast("reason", r); }
          continue;
        }
        if (m.subject.startsWith(`${L}.power.`)) {
          const p = m.json<LivePower>();
          // Heartbeats are forwarded too: the dashboard uses them to know the EMS is still talking.
          if (this.applyPower(p)) this.broadcast("power", p);
          continue;
        }
        const s = m.json<LiveState>();
        if (this.apply(s)) this.broadcast("state", s);
      }
    })();
  }

  publishReasons(nc: NatsConnection, rows: InsertedReason[], codes: Map<number, string>) {
    for (const r of rows) {
      const code = codes.get(r.machine_id)!;
      nc.publish(`${L}.reason.${code}`, JSON.stringify({ machine_id: r.machine_id, stop_ts: new Date(r.stop_ts).toISOString(), reason_id: r.reason_id }));
    }
  }

  publishPower(nc: NatsConnection, rows: InsertedPower[], codes: Map<number, string>) {
    for (const r of rows) {
      const code = codes.get(r.feeder_id)!;
      const p: LivePower = { feeder_id: r.feeder_id, feeder: code, supply_id: r.supply_id, ts: new Date(r.ts).toISOString(), seq: r.seq };
      nc.publish(`${L}.power.${code}`, JSON.stringify(p));
    }
  }

  publishCommitted(nc: NatsConnection, rows: InsertedState[], codes: Map<number, string>) {
    const committed_at = new Date().toISOString();
    for (const r of rows) {
      const code = codes.get(r.machine_id)!;
      const s: LiveState = { machine_id: r.machine_id, machine: code, color_id: r.color_id, product_id: r.product_id,
                             ts: new Date(r.ts).toISOString(), seq: Number(r.seq), committed_at };
      nc.publish(`${L}.${code}`, JSON.stringify(s));
    }
  }
}
