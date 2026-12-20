// Durable JetStream consumer: validate -> write to TimescaleDB -> ack -> fan out.
// At-least-once: a message is acked only after its batch committed. A crash before
// the ack means redelivery, which the primary key turns into a no-op.
import { jetstream, jetstreamManager, AckPolicy, DeliverPolicy, type JsMsg } from "@nats-io/jetstream";
import { headers, type NatsConnection } from "@nats-io/transport-node";
import type { Sql } from "./db";
import { parseMessage, type LampState, type PartCount, type PowerState, type StopReason } from "./contract";
import { loadLookups, resolve, writeBatch, type Lookups, type InsertedState, type InsertedPower, type InsertedReason, type InsertedCount } from "./writer";
import { INGEST_STREAMS, INGEST_DURABLE, SUBJECTS } from "./bus";
import { stats } from "./stats";

const MAX_BATCH = 1000;
const LINGER_MS = 5; // wait this long for more messages before writing a batch
// Parallel writer lanes. A message goes to the lane of its machine (or feeder), so one
// machine's events are still written in order; each lane is one connection, one PostgreSQL
// backend, one core.
export const WRITERS = Math.max(1, Number(process.env.WRITERS ?? 4));
const laneOf = (subject: string) => {
  const key = subject.split(".").at(-2) ?? subject; // oee.v1.{site}.{area}.{line}.{machine}.{kind}
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return (h >>> 0) % WRITERS;
};

export async function startIngest(
  nc: NatsConnection,
  sql: Sql,
  onCommitted: (s: InsertedState[], codes: Map<number, string>, oldestCount: number | null, p: InsertedPower[], feeders: Map<number, string>, r: InsertedReason[], c: InsertedCount[]) => void,
) {
  const jsm = await jetstreamManager(nc);
  const js = jetstream(nc);
  const cfg = {
    durable_name: INGEST_DURABLE,
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.All,
    ack_wait: 30e9,
    max_ack_pending: Math.max(20_000, MAX_BATCH * WRITERS * 4),
    max_deliver: -1,
  };
  // The plant's central stream. add() refuses a changed config (e.g. a different writer
  // count): update the durable then.
  const consumers = [];
  for (const { name } of INGEST_STREAMS) {
    try {
      await jsm.consumers.add(name, cfg);
    } catch {
      await jsm.consumers.update(name, INGEST_DURABLE, cfg);
    }
    consumers.push(await js.consumers.get(name, INGEST_DURABLE));
  }

  let lookups: Lookups = await loadLookups(sql);
  const codeById = () => new Map([...lookups.machine].map(([c, id]) => [id, c]));
  const feederById = () => new Map([...lookups.feeder].map(([c, id]) => [id, c]));
  let codes = codeById();

  const deadLetter = async (m: JsMsg, reason: string, detail: string) => {
    const h = headers();
    h.set("Oee-Error", reason);
    h.set("Oee-Error-Detail", detail.slice(0, 500));
    h.set("Oee-Original-Subject", m.subject);
    await js.publish(`${SUBJECTS.dlq}.${reason}`, m.data, { headers: h });
    stats.deadLettered++;
    stats.dlqByReason[reason] = (stats.dlqByReason[reason] ?? 0) + 1;
    m.ack();
  };

  const flush = async (batch: JsMsg[]) => {
    const t0 = performance.now();
    const states: LampState[] = [];
    const counts: PartCount[] = [];
    const powers: PowerState[] = [];
    const reasons: StopReason[] = [];
    const keep: JsMsg[] = [];
    for (const m of batch) {
      const p = parseMessage(m.subject, m.data);
      if (!p.ok) {
        await deadLetter(m, p.reason, p.detail);
        continue;
      }
      let err = resolve(lookups, p.kind, p.msg);
      if (err) {
        // master data may have grown since start: reload once
        lookups = await loadLookups(sql);
        codes = codeById();
        err = resolve(lookups, p.kind, p.msg);
      }
      if (err) {
        await deadLetter(m, "unknown_reference", err);
        continue;
      }
      if (p.kind === "state") states.push(p.msg);
      else if (p.kind === "count") counts.push(p.msg);
      else if (p.kind === "reason") reasons.push(p.msg);
      else powers.push(p.msg);
      keep.push(m);
    }
    if (!keep.length) return;
    try {
      const r = await writeBatch(sql, lookups, states, counts, powers, reasons);
      for (const m of keep) m.ack();
      const now = Date.now();
      // Live messages only: history and test bursts carry old timestamps.
      for (const s of states) {
        const d = now - Date.parse(s.ts);
        if (d < 60_000) stats.edgeToCommitMs.push(d);
      }
      stats.states += r.states.length;
      stats.counts += r.counts;
      stats.powers += r.powers.length;
      stats.reasons += r.reasons.length;
      stats.duplicates += r.stateDuplicates + r.countDuplicates;
      stats.batches++;
      stats.lastBatchMs = performance.now() - t0;
      onCommitted(r.states, codes, r.oldestCount, r.powers, feederById(), r.reasons, r.countRows);
    } catch (e) {
      stats.dbErrors++;
      console.error("ingest batch failed, will be redelivered:", (e as Error).message);
      for (const m of keep) m.nak(2000);
    }
  };

  // Single-flight per lane: while one batch is being written, the next one keeps filling, so
  // under load batches grow towards MAX_BATCH instead of queueing many small ones.
  const lanes = Array.from({ length: WRITERS }, () => ({
    buf: [] as JsMsg[],
    timer: null as ReturnType<typeof setTimeout> | null,
    running: null as Promise<void> | null,
  }));
  const pump = (l: (typeof lanes)[number]) => {
    if (l.timer) {
      clearTimeout(l.timer);
      l.timer = null;
    }
    if (l.running) return;
    l.running = (async () => {
      while (l.buf.length) await flush(l.buf.splice(0, MAX_BATCH)).catch((e) => console.error(e));
      l.running = null;
    })();
  };

  const subs = await Promise.all(
    consumers.map((consumer) =>
      consumer.consume({
        max_messages: MAX_BATCH * Math.max(4, WRITERS * 2),
        callback: (m) => {
          stats.received++;
          const l = lanes[laneOf(m.subject)];
          l.buf.push(m);
          if (l.buf.length >= MAX_BATCH) pump(l);
          else if (!l.timer && !l.running) l.timer = setTimeout(() => pump(l), LINGER_MS);
        },
      }),
    ),
  );
  return {
    stop: async () => {
      await Promise.all(subs.map((s) => s.close()));
      await Promise.all(lanes.flatMap((l) => (l.running ? [l.running] : [])));
    },
    reloadLookups: async () => {
      lookups = await loadLookups(sql);
      codes = codeById();
    },
  };
}

export async function consumerLag(nc: NatsConnection) {
  const jsm = await jetstreamManager(nc);
  // INGEST=external: the Rust worker's durable (ingest-worker/src/main.rs)
  const durable = process.env.INGEST === "external" ? "ingest-worker" : INGEST_DURABLE;
  const all = await Promise.all(INGEST_STREAMS.map(({ name }) => jsm.consumers.info(name, durable)));
  return { pending: all.reduce((a, i) => a + i.num_pending, 0), ackPending: all.reduce((a, i) => a + i.num_ack_pending, 0), redelivered: all.reduce((a, i) => a + i.num_redelivered, 0) };
}

// Batches written by the Rust ingest worker: same rows as onCommitted gets from the ingest here.
type Notice = {
  states: (Omit<InsertedState, "ts"> & { ts: string })[];
  counts: (Omit<InsertedCount, "ts"> & { ts: string })[];
  powers: (Omit<InsertedPower, "ts"> & { ts: string })[];
  reasons: (Omit<InsertedReason, "stop_ts"> & { stop_ts: string })[];
  oldest_count: number | null;
  received: number;
  duplicates: number;
  dead: Record<string, number>;
};
export async function followCommitted(nc: NatsConnection, sql: Sql, onCommitted: Parameters<typeof startIngest>[2]) {
  let lookups = await loadLookups(sql);
  const maps = () => ({ codes: new Map([...lookups.machine].map(([c, id]) => [id, c])), feeders: new Map([...lookups.feeder].map(([c, id]) => [id, c])) });
  let m = maps();
  const sub = nc.subscribe(SUBJECTS.committed);
  // Errors: a notice that fails (bad JSON, a throwing handler) is logged and skipped, and a failed
  // lookup reload keeps the old lookups (it is retried with the next notice naming a new machine).
  // Before, either was an unhandled rejection, which exits Bun: one database blip during a reload
  // took the live board and the API down with it. If the subscription itself fails, exit with a
  // message so the container restarts.
  (async () => {
    for await (const msg of sub)
      try {
        const n = msg.json<Notice>();
        if (n.states.some((s) => !m.codes.has(s.machine_id)) || n.powers.some((p) => !m.feeders.has(p.feeder_id))) {
          try {
            lookups = await loadLookups(sql);
            m = maps();
          } catch (e) {
            console.error("lookup reload failed, kept the old lookups:", (e as Error).message);
          }
        }
        const states = n.states.map((s) => ({ ...s, ts: new Date(s.ts) }));
        const now = Date.now();
        for (const s of states) {
          const d = now - s.ts.getTime();
          if (d < 60_000) stats.edgeToCommitMs.push(d);
        }
        stats.received += n.received + Object.values(n.dead).reduce((a, b) => a + b, 0);
        stats.states += n.states.length;
        stats.counts += n.counts.length;
        stats.powers += n.powers.length;
        stats.reasons += n.reasons.length;
        stats.duplicates += n.duplicates;
        for (const [r, k] of Object.entries(n.dead)) {
          stats.deadLettered += k;
          stats.dlqByReason[r] = (stats.dlqByReason[r] ?? 0) + k;
        }
        if (!n.received) continue;
        stats.batches++;
        onCommitted(
          states,
          m.codes,
          n.oldest_count,
          n.powers.map((p) => ({ ...p, ts: new Date(p.ts) })),
          m.feeders,
          n.reasons.map((r) => ({ ...r, stop_ts: new Date(r.stop_ts) })),
          n.counts.map((c) => ({ ...c, ts: new Date(c.ts) })),
        );
      } catch (e) {
        console.error("committed notice skipped:", (e as Error).message);
      }
  })().catch((e) => {
    console.error("committed notices: subscription failed:", e);
    process.exit(1);
  });
  return { stop: () => sub.unsubscribe() };
}
