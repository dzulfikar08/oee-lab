// Ingest throughput: publish N contract messages over MQTT as fast as the broker accepts
// them (QoS 1, one connection per line), then wait until the reporting consumer has
// written and acked all of them. Progress is read from the NATS monitoring endpoint.
// Timestamps are in January 2025, far before any report range, so live reports are unaffected.
//   bun tools/burst.ts [messages=100000]
import mqtt from "mqtt";
import { loadRegister, topic } from "../src/model";

const N = Number(process.argv[2] ?? 100_000);
const MQTT_URL = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const MON = process.env.NATS_MON ?? "http://localhost:8222";
const reg = await loadRegister();
const machines = reg.machines;
const lines = [...new Set(machines.map((m) => m.line))];
const clients = await Promise.all(lines.map((l, i) => mqtt.connectAsync(MQTT_URL, { clientId: `burst-${i}-${Date.now()}`, clean: true })));
const byLine = new Map(lines.map((l, i) => [l, clients[i]]));

async function consumer() {
  const j = await (await fetch(`${MON}/jsz?consumers=true`)).json();
  const c = j.account_details?.[0]?.stream_detail?.find((s: any) => s.name === "OEE_INGEST")?.consumer_detail?.find((c: any) => c.name === "reporting-ingest");
  return { pending: c?.num_pending ?? 0, ackPending: c?.num_ack_pending ?? 0, delivered: c?.delivered?.stream_seq ?? 0 };
}

const base = Date.parse("2025-01-06T00:00:00Z") + Math.floor(Math.random() * 1e6) * 1000;
const t0 = performance.now();
const pubs: Promise<unknown>[] = [];
for (let i = 0; i < N; i++) {
  const a = machines[i % machines.length];
  const k = Math.floor(i / machines.length);
  const ts = new Date(base + k * 60_000).toISOString();
  const payload = i % 4 === 0
    ? { schema: "oee.lamp-state/1", machine: a.code, seq: i, ts, color: ["GREEN", "YELLOW", "RED", "BLUE"][k % 4], product: a.products[0].product }
    : { schema: "oee.part-count/1", machine: a.code, seq: i, ts, window_s: 60, product: a.products[0].product, good: 3, reject: 0 };
  pubs.push(byLine.get(a.line)!.publishAsync(topic(a, i % 4 === 0 ? "state" : "count"), JSON.stringify(payload), { qos: 1 }));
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
