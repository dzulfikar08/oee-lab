// Durable JetStream consumer: validate -> write to TimescaleDB -> ack -> fan out.
// At-least-once: a message is acked only after its batch committed. A crash before
// the ack means redelivery, which the primary key turns into a no-op.
import { jetstream, jetstreamManager, AckPolicy, DeliverPolicy, type JsMsg } from "@nats-io/jetstream";
import { headers, type NatsConnection } from "@nats-io/transport-node";
import type { Sql } from "./db";
import { parseMessage, type LampState, type PartCount, type PowerState, type StopReason } from "./contract";
import { loadLookups, resolve, writeBatch, type Lookups, type InsertedState, type InsertedPower, type InsertedReason, type InsertedCount } from "./writer";
import { STREAMS, INGEST_DURABLE } from "./bus";
import { stats } from "./stats";

const MAX_BATCH = 1000;
const LINGER_MS = 5;   // wait this long for more messages before writing a batch

export async function startIngest(nc: NatsConnection, sql: Sql,
                                  onCommitted: (s: InsertedState[], codes: Map<number, string>, oldestCount: number | null,
                                                p: InsertedPower[], feeders: Map<number, string>, r: InsertedReason[], c: InsertedCount[]) => void) {
  const jsm = await jetstreamManager(nc);
  const js = jetstream(nc);
  await jsm.consumers.add(STREAMS.ingest.name, {
    durable_name: INGEST_DURABLE,
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.All,
    ack_wait: 30e9,
    max_ack_pending: 20_000,
    max_deliver: -1,
  });
  const consumer = await js.consumers.get(STREAMS.ingest.name, INGEST_DURABLE);

  let lookups: Lookups = await loadLookups(sql);
  const codeById = () => new Map([...lookups.machine].map(([c, id]) => [id, c]));
  const feederById = () => new Map([...lookups.feeder].map(([c, id]) => [id, c]));
  let codes = codeById();

  let buf: JsMsg[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const deadLetter = async (m: JsMsg, reason: string, detail: string) => {
    const h = headers();
    h.set("Oee-Error", reason);
    h.set("Oee-Error-Detail", detail.slice(0, 500));
    h.set("Oee-Original-Subject", m.subject);
    await js.publish(`oee.dlq.${reason}`, m.data, { headers: h });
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
      if (!p.ok) { await deadLetter(m, p.reason, p.detail); continue; }
      let err = resolve(lookups, p.kind, p.msg);
      if (err) {   // master data may have grown since start: reload once
        lookups = await loadLookups(sql);
        codes = codeById();
        err = resolve(lookups, p.kind, p.msg);
      }
      if (err) { await deadLetter(m, "unknown_reference", err); continue; }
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
      for (const s of states) { const d = now - Date.parse(s.ts); if (d < 60_000) stats.edgeToCommitMs.push(d); }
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

  // Single-flight: while one batch is being written, the next one keeps filling, so under
  // load batches grow towards MAX_BATCH instead of queueing many small ones.
  let running: Promise<void> | null = null;
  const pump = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (running) return;
    running = (async () => {
      while (buf.length) await flush(buf.splice(0, MAX_BATCH)).catch((e) => console.error(e));
      running = null;
    })();
  };

  const sub = await consumer.consume({
    max_messages: MAX_BATCH * 4,
    callback: (m) => {
      stats.received++;
      buf.push(m);
      if (buf.length >= MAX_BATCH) pump();
      else if (!timer && !running) timer = setTimeout(pump, LINGER_MS);
    },
  });
  return {
    stop: async () => { await sub.close(); await running; },
    reloadLookups: async () => { lookups = await loadLookups(sql); codes = codeById(); },
  };
}

export async function consumerLag(nc: NatsConnection) {
  const jsm = await jetstreamManager(nc);
  const i = await jsm.consumers.info(STREAMS.ingest.name, INGEST_DURABLE);
  return { pending: i.num_pending, ackPending: i.num_ack_pending, redelivered: i.num_redelivered };
}
