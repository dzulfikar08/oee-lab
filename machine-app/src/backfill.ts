// Writes months of machine history to stdout as NDJSON in the contract's bulk format:
//   {"topic": "oee/v1/...", "payload": {...}}
// The reporting team imports it with its own tool. Nothing here touches their database.
//
//   bun src/backfill.ts --months 6 [--machines 200] [--end 2026-12-10T00:00:00Z] > history.ndjson
import { parseArgs } from "node:util";
import { Counter, Machine, loadRegister, topic, type Asset } from "./model";

const { values: o } = parseArgs({
  options: {
    months: { type: "string", default: "6" },
    days: { type: "string" },
    machines: { type: "string", default: "200" },
    end: { type: "string" },
    window: { type: "string", default: "300" },
  },
});
const H = 3_600_000;
const end = o.end ? Date.parse(o.end) : Math.floor(Date.now() / H) * H;
const days = o.days ? Number(o.days) : Number(o.months) * 30.4;
const start = Math.floor((end - days * 24 * H) / H) * H;
const windowMs = Number(o.window) * 1000;

const reg = await loadRegister();
const assets = reg.machines.slice(0, Number(o.machines));
const out = Bun.stdout.writer();
let n = 0;
const iso = (t: number) => new Date(t).toISOString();

function line(a: Asset, kind: "state" | "count", payload: object) {
  out.write(JSON.stringify({ topic: topic(a, kind), payload }) + "\n");
  n++;
}

const t0 = performance.now();
for (const a of assets) {
  const m = new Machine(a);
  const counter = new Counter(m, windowMs);
  let seq = 0;
  const emitCount = (c: { ts: number; window_s: number; product: string; good: number; reject: number }) =>
    line(a, "count", { schema: "oee.part-count/1", machine: a.code, seq: ++seq, ts: iso(c.ts), window_s: c.window_s, product: c.product, good: c.good, reject: c.reject });
  let cur = m.start(start);
  line(a, "state", { schema: "oee.lamp-state/1", machine: a.code, seq: ++seq, ts: iso(cur.ts), color: cur.color, product: cur.product });
  let t = start;
  while (t < end) {
    const next = Math.min(m.nextAt(), end);
    counter.advance(t, next, m.color, m.product, emitCount);
    t = next;
    if (t >= end) break;
    const tr = m.step(t);
    if (tr) line(a, "state", { schema: "oee.lamp-state/1", machine: a.code, seq: ++seq, ts: iso(tr.ts), color: tr.color, product: tr.product });
  }
  counter.flush(emitCount);
  await out.flush();
}
await out.end();
console.error(`backfill: ${assets.length} machines, ${days.toFixed(0)} days, ${n} messages in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
