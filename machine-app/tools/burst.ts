// Ingest throughput: publish N contract messages over MQTT as fast as the broker accepts
// them (QoS 1, one connection per line), then wait until the reporting consumer has
// written and acked all of them. Progress is read from the NATS monitoring endpoint.
// The messages are part counts with zero parts, timestamped now: they take the full ingest path
// (validation, insert, acknowledgement) but change no report. Backdated test data would not do:
// a late lamp event changes history up to the machine's next event, which is real work but
// measures late-data recomputation, not ingest.
//   bun tools/burst.ts [messages=100000]
import mqtt from "mqtt";
import { loadRegister, topic } from "../src/model";

const N = Number(process.argv[2] ?? 100_000);
const MQTT_URL = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const MON = process.env.NATS_MON ?? "http://localhost:8222";
const reg = await loadRegister();
const machines = reg.machines;
const lines = [...new Set(machines.map((m) => m.line))];
const clients = await Promise.all(lines.map((l, i) => mqtt.connectAsync(MQTT_URL, { clientId: `burst-${i}-${Date.now()}`, clean: true, ...(process.env.NATS_PLANT_DEVICES_PASSWORD ? { username: process.env.MQTT_USER ?? "devices", password: process.env.NATS_PLANT_DEVICES_PASSWORD } : {}) })));
const byLine = new Map(lines.map((l, i) => [l, clients[i]]));

// The ingest's durable: the Rust worker's by default, "reporting-ingest" with INGEST=service.
const DURABLE = process.env.DURABLE ?? (process.env.INGEST === "service" ? "reporting-ingest" : "ingest-worker");
async function consumer() {
  const j = await (await fetch(`${MON}/jsz?consumers=true`)).json();
  // the plant's central stream (OEE_<SITE>); MQTT goes to the plant's leaf (sg01: :1883)
  const cs = (j.account_details?.[0]?.stream_detail ?? []).filter((s: any) => new RegExp(`^OEE_${(process.env.SITE ?? "sg01").toUpperCase()}(_[0-9]+)?$`).test(s.name))
    .map((s: any) => s.consumer_detail?.find((c: any) => c.name === DURABLE)).filter(Boolean);
  const sum = (f: (c: any) => number) => cs.reduce((a: number, c: any) => a + (f(c) ?? 0), 0);
  return { pending: sum((c) => c.num_pending), ackPending: sum((c) => c.num_ack_pending), delivered: sum((c) => c.delivered?.stream_seq) };
}

const base = Math.floor((Date.now() - 60_000) / 60_000) * 60_000;   // a whole minute, inside the current hour
const runId = (Date.now() % 1e6) * 1e6;
const t0 = performance.now();
const pubs: Promise<unknown>[] = [];
for (let i = 0; i < N; i++) {
  const a = machines[i % machines.length];
  const ts = new Date(base).toISOString();
  const payload = { schema: "oee.part-count/1", machine: a.code, seq: 1e12 + runId + i, ts, window_s: 60, product: a.products[0].product, good: 0, reject: 0 };
  pubs.push(byLine.get(a.line)!.publishAsync(topic(a, "count"), JSON.stringify(payload), { qos: 1 }));
  if (pubs.length >= 2000) await Promise.all(pubs.splice(0));
}
await Promise.all(pubs);
const t1 = performance.now();
let c = await consumer();
while (c.pending > 0 || c.ackPending > 0) {
  await new Promise((r) => setTimeout(r, 100));
  c = await consumer();
}
const t2 = performance.now();
for (const cl of clients) await cl.endAsync();
const s = (ms: number) => (ms / 1000).toFixed(1);
console.log(`${N} messages: published and PUBACKed in ${s(t1 - t0)} s (${Math.round(N / ((t1 - t0) / 1000))}/s), ` +
  `all written to TimescaleDB and acked after ${s(t2 - t0)} s (${Math.round(N / ((t2 - t0) / 1000))}/s end to end)`);
