// Steady load from a synthetic plant (contract/tools/gen-load-plant.ts) at realistic rates, into
// the plant's own NATS (its leaf node), the way a gateway publishes: every machine a part count
// every 15 s, a lamp change on average every 3 minutes, every feeder a power report every minute.
// About 0.072 messages/s per machine. tools/scale-test.sh measures what it costs.
//   SITE=ld01 NATS_URL=nats://localhost:4225 bun bench/plant-load.ts <seconds>
import { connect } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { labLogin } from "../src/bus";

const SITE = process.env.SITE ?? "ld01";
const SECONDS = Number(process.argv[2] ?? 300);
const reg = await Bun.file(new URL(`../../contract/assets/plant-${SITE}.json`, import.meta.url)).json();
const nc = await connect({ servers: process.env.NATS_URL ?? "nats://localhost:4225", ...labLogin("plant") });
const js = jetstream(nc);
// The plant's stream, as its gateway would create it (edge-gateway/src/main.rs).
const jsm = await jetstreamManager(nc);
// The plant's streams, as the gateway creates them: partitions PLANT_0..n-1 (nats/leaf.conf) and PLANT.
const PARTITIONS = Number(process.env.PARTITIONS ?? 4);
for (const [name, subject] of [["PLANT", `oee.v1.${SITE}.>`], ...Array.from({ length: PARTITIONS }, (_, i) => [`PLANT_${i}`, `oee.${i}.v1.${SITE}.>`])]) {
  await jsm.streams.info(name).catch(() => jsm.streams.add({ name, subjects: [subject], max_age: 7 * 24 * 3600e9 }));
}
const enc = new TextEncoder();
const COLORS: [string, number][] = [["GREEN", 0.7], ["YELLOW", 0.1], ["RED", 0.1], ["BLUE", 0.05], ["WHITE", 0.05]];
const pick = () => { let r = Math.random(); for (const [c, w] of COLORS) if ((r -= w) < 0) return c; return "GREEN"; };
const expo = (mean: number) => -Math.log(1 - Math.random()) * mean;

let seq = Date.now() * 1000;
const t0 = Date.now();
type M = { code: string; subject: string; nextCount: number; nextState: number };
const ms: M[] = reg.machines.map((m: any, i: number) => ({
  code: m.code, subject: `oee.v1.${SITE}.${m.area}.${m.line}.${m.code}`,
  nextCount: t0 + (i % 15000), nextState: t0 + expo(180_000),
}));
const feeders = reg.feeders.map((f: any, i: number) => ({ code: f.code, next: t0 + i * 1000 }));
let sent = 0, inflight: Promise<unknown>[] = [];
const pub = (subject: string, payload: object) => {
  inflight.push(js.publish(subject, enc.encode(JSON.stringify(payload))));
  sent++;
};
while (Date.now() - t0 < SECONDS * 1000) {
  const now = Date.now(), iso = new Date(now).toISOString();
  for (const m of ms) {
    if (now >= m.nextCount) {
      const w = Math.floor(now / 15000) * 15000 - 15000;
      pub(`${m.subject}.count`, { schema: "oee.part-count/1", machine: m.code, seq: seq++, ts: new Date(w).toISOString(),
                                  window_s: 15, product: "P-101", good: Math.floor(Math.random() * 2), reject: Math.random() < 0.05 ? 1 : 0 });
      m.nextCount += 15000;
    }
    if (now >= m.nextState) {
      pub(`${m.subject}.state`, { schema: "oee.lamp-state/1", machine: m.code, seq: seq++, ts: iso, color: pick(), product: "P-101" });
      m.nextState = now + expo(180_000);
    }
  }
  for (const f of feeders) {
    if (now >= f.next) {
      pub(`oee.v1.${SITE}.energy.ems.${f.code}.power`, { schema: "oee.power-state/1", feeder: f.code, seq: seq++, ts: iso, energized: true, voltage_v: 400 });
      f.next += 60_000;
    }
  }
  if (inflight.length) { await Promise.all(inflight); inflight = []; }
  await Bun.sleep(100);
}
console.log(JSON.stringify({ site: SITE, machines: ms.length, seconds: SECONDS, sent, per_s: Math.round(sent / SECONDS) }));
await nc.close();
