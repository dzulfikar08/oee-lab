// MQTT intake of a broker on its own: N part counts with zero parts from 24 MQTT connections
// (one per line, QoS 1), timed until every PUBACK is back. Nothing waits for a consumer.
//   MQTT_URL=mqtt://localhost:1883 bun tools/mqtt-intake.ts 100000
import mqtt from "mqtt";
import { loadRegister } from "../src/model";

const N = Number(process.argv[2] ?? 100_000);
const URL_ = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const machines = (await loadRegister()).machines;
const lines = [...new Set(machines.map((m) => m.line))].slice(0, 24);
const clients = await Promise.all(lines.map((l, i) => mqtt.connectAsync(URL_, { clientId: `intake-${i}-${Date.now()}`, clean: true, ...(process.env.NATS_PLANT_DEVICES_PASSWORD ? { username: process.env.MQTT_USER ?? "devices", password: process.env.NATS_PLANT_DEVICES_PASSWORD } : {}) })));
const ts = new Date(Math.floor((Date.now() - 60_000) / 60_000) * 60_000).toISOString();
const run = (Date.now() % 1e6) * 1e6;
const t0 = performance.now();
const per = Math.ceil(N / clients.length);
await Promise.all(clients.map(async (c, ci) => {
  const ms = machines.filter((m) => m.line === lines[ci]);
  const inflight: Promise<unknown>[] = [];
  for (let i = 0; i < per; i++) {
    const m = ms[i % ms.length];
    const p = { schema: "oee.part-count/1", machine: m.code, seq: 1e12 + run + ci * per + i, ts, window_s: 60, product: m.products[0].product, good: 0, reject: 0 };
    inflight.push(c.publishAsync(`oee/v1/${m.site}/${m.area}/${m.line}/${m.code}/count`, JSON.stringify(p), { qos: 1 }));
    if (inflight.length >= 500) await Promise.all(inflight.splice(0));
  }
  await Promise.all(inflight);
}));
const s = (performance.now() - t0) / 1000;
console.log(JSON.stringify({ broker: URL_.replace(/\/\/.*@/, "//"), messages: per * clients.length, seconds: +s.toFixed(2), per_s: Math.round(per * clients.length / s) }));
await Promise.all(clients.map((c) => c.endAsync()));
