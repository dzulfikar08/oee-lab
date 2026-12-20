// Live fan-out, beside the archive rather than behind it. The live path (livepath.ts) reads each
// plant's events from the hub as they arrive and shows them here at once, while the ingest writes
// the same events to TimescaleDB. A slow or stopped database delays history, not the floor screen.
// Each change is also published to oee.live.v1.<site>.<machine>: OEE_LIVE keeps the last message
// per machine, so a restarted service starts from a full snapshot. Every dashboard connection is
// served from these in-memory maps: no database query and no polling per client.
// Shift counts are the exception: they are sums, and only the database's primary key tells a
// redelivered count from a new one, so they still come from the committed rows.
import { jetstream, DeliverPolicy } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Sql } from "./db";
import type { InsertedState, InsertedPower, InsertedReason, InsertedCount } from "./writer";
import { STREAMS, SUBJECTS } from "./bus";

const L = SUBJECTS.live; // oee.live.v1.<site>

export type LiveState = {
  machine_id: number;
  machine: string;
  color_id: number;
  product_id: number | null;
  ts: string;
  seq: number;
  seen_at: string; // when the live path saw it (not when it was archived)
};
export type LivePower = { feeder_id: number; feeder: string; supply_id: number; ts: string; seq: number };
// Running totals of the current shift, per machine (ISO 22400: good GQ, scrap SQ, rework RQ).
export type LiveCount = { machine_id: number; shift_start: string; good: number; reject: number; rework: number };
export type LiveReason = { machine_id: number; stop_ts: string; reason_id: number };
type Listener = (event: string, data: unknown) => void;

export class LiveHub {
  readonly states = new Map<number, LiveState>();
  readonly power = new Map<number, LivePower>(); // last EMS report per feeder
  readonly reasons = new Map<number, LiveReason>(); // newest reason per machine (for its latest stop)
  readonly counts = new Map<number, LiveCount>(); // current shift totals
  shift = { start: "", end: "" };
  private countDirty = new Set<number>();
  // How far the archive has got: the newest lamp event the database has committed, and when.
  // The floor can be ahead of it during a backlog; /api/health shows by how much.
  archive = { through: "", at: "" };
  private listeners = new Set<Listener>();

  subscribe(l: Listener) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  get clients() {
    return this.listeners.size;
  }

  broadcast(event: string, data: unknown) {
    for (const l of this.listeners) l(event, data);
  }

  private apply(s: LiveState): boolean {
    const cur = this.states.get(s.machine_id);
    if (cur && (cur.ts > s.ts || (cur.ts === s.ts && cur.seq >= s.seq))) return false; // stale
    this.states.set(s.machine_id, s);
    return true;
  }

  // a reason for a later stop, or a different reason for the same stop (an operator's correction)
  private newReason(r: LiveReason): boolean {
    const cur = this.reasons.get(r.machine_id);
    return !cur || cur.stop_ts < r.stop_ts || (cur.stop_ts === r.stop_ts && cur.reason_id !== r.reason_id);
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
    const a = Date.parse(this.shift.start),
      b = Date.parse(this.shift.end);
    for (const r of rows) {
      const t = new Date(r.ts).getTime();
      if (t < a || t >= b) continue; // late counts for an earlier shift go to the reports only
      const c = this.counts.get(r.machine_id) ?? { machine_id: r.machine_id, shift_start: this.shift.start, good: 0, reject: 0, rework: 0 };
      c.good += r.good;
      c.reject += r.reject;
      c.rework += r.rework;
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
             to_json(e.ts)#>>'{}' ts, e.seq, to_json(e.received_at)#>>'{}' seen_at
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
    // Errors: a message that fails (bad JSON, a throwing listener) is logged and skipped. Before, it
    // was an unhandled rejection, which exits Bun. If the consumer itself fails, exit with a message
    // so the container restarts. (try/catch costs nothing per message while nothing throws.)
    (async () => {
      for await (const m of msgs)
        try {
          if (m.subject.startsWith(`${L}.count.`)) {
            const c = m.json<LiveCount>();
            if (c.shift_start !== this.shift.start) continue; // an earlier shift
            this.counts.set(c.machine_id, c);
            pendingCounts.set(c.machine_id, c);
            continue;
          }
          if (m.subject.startsWith(`${L}.reason.`)) {
            const r = m.json<LiveReason>();
            if (this.newReason(r)) {
              this.reasons.set(r.machine_id, r);
              this.broadcast("reason", r);
            }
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
        } catch (e) {
          console.error(`live message on ${m.subject} skipped:`, (e as Error).message);
        }
    })().catch((e) => {
      console.error("live stream consumer failed:", e);
      process.exit(1);
    });
  }

  // A change seen by the live path: shown now (if it is newer than what is shown), and kept in
  // OEE_LIVE for the next start. follow() gets it back from there and drops it as not newer.
  showStates(nc: NatsConnection, rows: InsertedState[], codes: Map<number, string>) {
    const seen_at = new Date().toISOString();
    for (const r of rows) {
      const code = codes.get(r.machine_id)!;
      const s: LiveState = { machine_id: r.machine_id, machine: code, color_id: r.color_id, product_id: r.product_id, ts: r.ts.toISOString(), seq: Number(r.seq), seen_at };
      if (!this.apply(s)) continue;
      this.broadcast("state", s);
      nc.publish(`${L}.${code}`, JSON.stringify(s));
    }
  }

  showReasons(nc: NatsConnection, rows: InsertedReason[], codes: Map<number, string>) {
    for (const r of rows) {
      const x: LiveReason = { machine_id: r.machine_id, stop_ts: r.stop_ts.toISOString(), reason_id: r.reason_id };
      if (!this.newReason(x)) continue;
      this.reasons.set(x.machine_id, x);
      this.broadcast("reason", x);
      nc.publish(`${L}.reason.${codes.get(r.machine_id)}`, JSON.stringify(x));
    }
  }

  showPower(nc: NatsConnection, rows: InsertedPower[], codes: Map<number, string>) {
    for (const r of rows) {
      const code = codes.get(r.feeder_id)!;
      const p: LivePower = { feeder_id: r.feeder_id, feeder: code, supply_id: r.supply_id, ts: r.ts.toISOString(), seq: r.seq };
      if (!this.applyPower(p)) continue;
      this.broadcast("power", p);
      nc.publish(`${L}.power.${code}`, JSON.stringify(p));
    }
  }

  // Rows the ingest committed: moves the archive watermark. Their lamp states were shown already.
  archived(rows: InsertedState[]) {
    for (const r of rows) {
      const t = r.ts.toISOString();
      if (t > this.archive.through) this.archive.through = t;
    }
    this.archive.at = new Date().toISOString();
  }

  /** The archive against the floor: the newest event shown and the newest written, and the gap. */
  archiveLag() {
    let shown = "";
    for (const s of this.states.values()) if (s.ts > shown) shown = s.ts;
    const behind = shown && this.archive.through ? Math.max(0, (Date.parse(shown) - Date.parse(this.archive.through)) / 1000) : null;
    return { shown_through: shown, archived_through: this.archive.through, last_commit_at: this.archive.at, behind_s: behind };
  }
}
