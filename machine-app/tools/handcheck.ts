// System test: publish a shift worked out by hand over MQTT, as a machine would, then ask
// the reporting API for that shift and compare. Covers the whole path: MQTT -> NATS
// JetStream -> validation -> TimescaleDB -> hourly rollups -> OEE formula -> HTTP.
//
// Machine IM-001, product P-101 (ideal cycle 23 s), morning shift of Mon 3 Mar 2025, Singapore time:
//   06:00 GREEN  07:30 RED  08:00 GREEN  10:00 YELLOW  10:15 GREEN  12:00 WHITE  13:00 GREEN  14:00 OFF
//   Run 375 min = 22,500 s. Stops: red 30 min, yellow 15 min, white 60 min.
//   Parts: 7 hours x (127 good + 3 reject) = 889 good, 21 reject, 910 total.
// With the initial definitions (WHITE = idle, a loss):
//   Availability = 22,500 / 28,800 = 0.781250
//   Performance  = 910 x 23 / 22,500 = 0.930222
//   Quality      = 889 / 910 = 0.976923
//   OEE          = 0.709965  (= 889 x 23 / 28,800)
//   bun tools/handcheck.ts
import mqtt from "mqtt";

const MQTT_URL = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const API = process.env.API_URL ?? "http://localhost:8787";
const TOPIC = "oee/v1/sg01/moulding/im-l1/IM-001";
const day = "2025-03-03";
const at = (hm: string) => `${day}T${hm}:00.000+08:00`;
const SEQ = 9_000_000_000;
const expected = { availability: 22500 / 28800, performance: (910 * 23) / 22500, quality: 889 / 910, oee: (889 * 23) / 28800 };

const c = await mqtt.connectAsync(MQTT_URL, { clientId: `handcheck-${Date.now()}`, ...(process.env.NATS_PLANT_DEVICES_PASSWORD ? { username: process.env.MQTT_USER ?? "devices", password: process.env.NATS_PLANT_DEVICES_PASSWORD } : {}) });
const lamp = [["06:00", "GREEN"], ["07:30", "RED"], ["08:00", "GREEN"], ["10:00", "YELLOW"], ["10:15", "GREEN"], ["12:00", "WHITE"], ["13:00", "GREEN"], ["14:00", "OFF"]];
let seq = SEQ;
for (const [t, color] of lamp)
  await c.publishAsync(`${TOPIC}/state`, JSON.stringify({ schema: "oee.lamp-state/1", machine: "IM-001", seq: seq++, ts: at(t), color, product: "P-101" }), { qos: 1 });
for (const h of ["06", "07", "08", "09", "10", "11", "13"])
  await c.publishAsync(`${TOPIC}/count`, JSON.stringify({ schema: "oee.part-count/1", machine: "IM-001", seq: seq++, ts: at(`${h}:00`), window_s: 3600, product: "P-101", good: 127, reject: 3 }), { qos: 1 });
await c.endAsync();
console.log("published 15 messages over MQTT, waiting for the rollup…");

const meta = await (await fetch(`${API}/api/meta`)).json();
const id = meta.machines.find((m: any) => m.code === "IM-001").id;
const seedVersion = 14;   // the initial definitions; later changes must not alter this result
const url = `${API}/api/report?grain=shift&by=plant&machine=${id}&version=${seedVersion}` +
  `&from=${encodeURIComponent(at("06:00"))}&to=${encodeURIComponent(at("14:00"))}`;
let row: any;
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  row = (await (await fetch(url)).json()).rows?.[0];
  if (row && Math.abs(row.run_s - 22500) < 1e-6 && row.good === 889) break;
}
let ok = true;
for (const [k, v] of Object.entries(expected)) {
  const got = row?.[k];
  const pass = typeof got === "number" && Math.abs(got - v) < 1e-9;
  ok &&= pass;
  console.log(`${pass ? "ok  " : "FAIL"} ${k.padEnd(12)} expected ${v.toFixed(6)}  got ${typeof got === "number" ? got.toFixed(6) : got}`);
}
process.exit(ok ? 0 : 1);
