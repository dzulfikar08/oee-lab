// Writes months of machine history to stdout as NDJSON in the contract's bulk format:
//   {"topic": "oee/v1/...", "payload": {...}}
// The reporting team imports it with its own tool. Nothing here touches their database.
//
//   bun src/backfill.ts --months 6 [--machines 200] [--end 2026-12-10T00:00:00Z] > history.ndjson
import { parseArgs } from "node:util";
import { Counter, Machine, Operator, rng, hash, loadRegister, loadFeeders, loadCatalogue, topic, powerTopic, outageSchedule, deadIntervals, feederReading, type Asset, type Color } from "./model";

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
const feeders = await loadFeeders();
const operator = new Operator(await loadCatalogue());
const outages = outageSchedule(feeders, start, end);
const assets = reg.machines.slice(0, Number(o.machines));
const out = Bun.stdout.writer();
let n = 0;
const iso = (t: number) => new Date(t).toISOString();

// write() only queues (it returns a promise when the pipe is full); the awaited flush() after each
// feeder and machine and end() write the queue out. A closed pipe rejects it, and the unhandled
// rejection ends the run with exit code 1, which is what a CLI should do when its reader is gone.
function line(a: Asset, kind: "state" | "count" | "reason", payload: object) {
  void out.write(JSON.stringify({ topic: topic(a, kind), payload }) + "\n");
  n++;
}

const t0 = performance.now();

// The EMS: a reading per feeder at every change and every 5 minutes.
const HEARTBEAT = 5 * 60_000;
for (const f of feeders) {
  let seq = 0;
  const changes = outages.flatMap((o) => [o.from, o.to]).filter((t) => t > start && t < end);
  const times = [...new Set([...Array.from({ length: Math.ceil((end - start) / HEARTBEAT) }, (_, i) => start + i * HEARTBEAT), ...changes])].sort((x, y) => x - y);
  for (const t of times) {
    const r = feederReading(feeders, outages, f.code, t);
    void out.write(
      JSON.stringify({
        topic: powerTopic(reg.site, f.code),
        payload: {
          schema: "oee.power-state/1",
          feeder: f.code,
          seq: ++seq,
          ts: iso(t),
          energized: r.energized,
          ...(r.energized ? { voltage_v: 400 } : { cause: r.cause, voltage_v: 0 }),
        },
      }) + "\n",
    );
    n++;
  }
  await out.flush();
}

for (const a of assets) {
  const m = new Machine(a);
  const counter = new Counter(m, windowMs);
  let seq = 0;
  const emitCount = (c: { ts: number; window_s: number; product: string; good: number; reject: number; rework: number }) =>
    line(a, "count", { schema: "oee.part-count/1", machine: a.code, seq: ++seq, ts: iso(c.ts), window_s: c.window_s, product: c.product, good: c.good, reject: c.reject, rework: c.rework });
  const cur = m.start(start);
  line(a, "state", { schema: "oee.lamp-state/1", machine: a.code, seq: ++seq, ts: iso(cur.ts), color: cur.color, product: cur.product });
  // The operator gives a reason for most stops, at the end of the stop or a little after;
  // for failures, maintenance adds the cause later (a second message: the newer one wins).
  const or = rng(hash(a.code) ^ 99);
  let stop: { ts: number; color: Color } | null = null;
  const closeStop = (end: number) => {
    if (!stop) return;
    const r = operator.reasonFor(a, stop.color, or);
    if (r) {
      const base = { schema: "oee.stop-reason/1", machine: a.code, stop_ts: iso(stop.ts), reason: r.reason, ...(r.failure ? { failure: r.failure, item: r.item } : {}) };
      const entered = Math.min(end + or() * 8 * 60_000, Date.now());
      line(a, "reason", { ...base, seq: ++seq, ts: iso(Math.max(entered, stop.ts)) });
      if (r.failure && or() < 0.6) {
        const closed = Math.min(end + (1 + or() * 23) * 3_600_000, Date.now());
        line(a, "reason", { ...base, failure: { ...r.failure, cause: operator.causeFor(or) }, seq: ++seq, ts: iso(Math.max(closed, stop.ts)) });
      }
    }
    stop = null;
  };
  const openStop = (ts: number, color: Color, restart = false) => {
    if (color !== "GREEN" && !m.scheduleImposed && !restart) stop = { ts, color };
  };

  // While its panel has no power the machine is dark and silent; when power returns it restarts.
  const dead = deadIntervals(feeders, outages, a.feeder);
  let d = 0;
  let t = start;
  while (t < end) {
    while (d < dead.length && dead[d].to <= t) d++;
    const cut = d < dead.length ? dead[d].from : Infinity;
    const next = Math.min(m.nextAt(), end, Math.max(cut, t));
    counter.advance(t, next, m.color, m.product, emitCount);
    t = next;
    if (t >= end) break;
    if (t >= cut) {
      counter.flush(emitCount);
      closeStop(t);
      t = Math.min(dead[d].to, end);
      if (t >= end) break;
      const tr = m.restore(t);
      line(a, "state", { schema: "oee.lamp-state/1", machine: a.code, seq: ++seq, ts: iso(tr.ts), color: tr.color, product: tr.product });
      openStop(tr.ts, tr.color, true);
      continue;
    }
    const tr = m.step(t);
    if (tr) {
      closeStop(tr.ts);
      line(a, "state", { schema: "oee.lamp-state/1", machine: a.code, seq: ++seq, ts: iso(tr.ts), color: tr.color, product: tr.product });
      openStop(tr.ts, tr.color);
    }
  }
  counter.flush(emitCount);
  await out.flush();
  stop = null;
}
await out.end();
console.error(
  `backfill: ${assets.length} machines, ${feeders.length} feeders, ${outages.length} power outages, ${days.toFixed(0)} days, ${n} messages in ${((performance.now() - t0) / 1000).toFixed(1)} s`,
);
