// Live fan-out. The ingest publishes each committed lamp state to oee.live.v1.<machine>.
// OEE_LIVE keeps the last message per machine, so this ordered consumer starts with a
// full snapshot and then follows changes. Every dashboard connection is served from
// this in-memory map: no database query and no polling per client.
import { jetstream, DeliverPolicy } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Sql } from "./db";
import type { InsertedState, InsertedPower, InsertedReason } from "./writer";
import { STREAMS } from "./bus";

export type LiveState = {
  machine_id: number; machine: string; color_id: number; product_id: number | null;
  ts: string; seq: number; committed_at: string;
};
export type LivePower = { feeder_id: number; feeder: string; supply_id: number; ts: string; seq: number };
export type LiveReason = { machine_id: number; stop_ts: string; reason_id: number };
type Listener = (event: string, data: unknown) => void;

export class LiveHub {
  readonly states = new Map<number, LiveState>();
  readonly power = new Map<number, LivePower>();   // last EMS report per feeder
  readonly reasons = new Map<number, LiveReason>(); // newest reason per machine (for its latest stop)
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
      filter_subjects: ["oee.live.v1.>"],
      deliver_policy: DeliverPolicy.LastPerSubject,
    });
    const msgs = await c.consume();
    (async () => {
      for await (const m of msgs) {
        if (m.subject.startsWith("oee.live.v1.reason.")) {
          const r = m.json<LiveReason>();
          const cur = this.reasons.get(r.machine_id);
          if (!cur || cur.stop_ts <= r.stop_ts) { this.reasons.set(r.machine_id, r); this.broadcast("reason", r); }
          continue;
        }
        if (m.subject.startsWith("oee.live.v1.power.")) {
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
      nc.publish(`oee.live.v1.reason.${code}`, JSON.stringify({ machine_id: r.machine_id, stop_ts: new Date(r.stop_ts).toISOString(), reason_id: r.reason_id }));
    }
  }

  publishPower(nc: NatsConnection, rows: InsertedPower[], codes: Map<number, string>) {
    for (const r of rows) {
      const code = codes.get(r.feeder_id)!;
      const p: LivePower = { feeder_id: r.feeder_id, feeder: code, supply_id: r.supply_id, ts: new Date(r.ts).toISOString(), seq: r.seq };
      nc.publish(`oee.live.v1.power.${code}`, JSON.stringify(p));
    }
  }

  publishCommitted(nc: NatsConnection, rows: InsertedState[], codes: Map<number, string>) {
    const committed_at = new Date().toISOString();
    for (const r of rows) {
      const code = codes.get(r.machine_id)!;
      const s: LiveState = { machine_id: r.machine_id, machine: code, color_id: r.color_id, product_id: r.product_id,
                             ts: new Date(r.ts).toISOString(), seq: Number(r.seq), committed_at };
      nc.publish(`oee.live.v1.${code}`, JSON.stringify(s));
    }
  }
}
