// Ingest drain benchmark: how fast the reporting service empties a backlog, which is what
// happens after an outage. Publishes N contract messages straight into JetStream while the
// service is stopped (so the broker's MQTT side is not what gets measured), then, once the
// service runs again, times the consumer from first progress until nothing is pending.
//   bun bench/drain.ts publish 200000
//   bun bench/drain.ts wait            (prints messages/s)
// The messages are part counts with zero parts, timestamped now: full ingest path
// (validation, insert, duplicate check, acknowledgement), no change to any report.
// tools/drain-bench.sh runs it for several writer counts.
import { connect } from "@nats-io/transport-node";
import { jetstream } from "@nats-io/jetstream";
import { labLogin } from "../src/bus";

const [cmd, nArg] = process.argv.slice(2);
const NATS_URL = process.env.NATS_URL ?? "nats://localhost:4222";
const MON = process.env.NATS_MON ?? "http://localhost:8222";

async function consumer() {
  const j = await (await fetch(`${MON}/jsz?consumers=true`)).json();
  const durable = process.env.DURABLE ?? (process.env.INGEST === "service" ? "reporting-ingest" : "ingest-worker");
  // the plant's central stream (OEE_<SITE>); publishing goes through the plant's leaf and back
  const cs = (j.account_details?.[0]?.stream_detail ?? []).filter((s: any) => new RegExp(`^OEE_${(process.env.SITE ?? "sg01").toUpperCase()}(_[0-9]+)?$`).test(s.name))
    .map((s: any) => s.consumer_detail?.find((c: any) => c.name === durable)).filter(Boolean);
  return { pending: cs.reduce((a: number, c: any) => a + c.num_pending + c.num_ack_pending, 0) };
}

if (cmd === "publish") {
  const N = Number(nArg ?? 200_000);
  const reg = await Bun.file(new URL("../../contract/assets/plant-sg01.json", import.meta.url)).json();
  const nc = await connect({ servers: NATS_URL, ...labLogin("hub") });
  const js = jetstream(nc);
  const ts = new Date(Math.floor((Date.now() - 60_000) / 60_000) * 60_000).toISOString();
  const run = (Date.now() % 1e6) * 1e6;
  const enc = new TextEncoder();
  const t0 = performance.now();
  let pending: Promise<unknown>[] = [];
  for (let i = 0; i < N; i++) {
    const m = reg.machines[i % reg.machines.length];
    const payload = { schema: "oee.part-count/1", machine: m.code, seq: 1e12 + run + i, ts, window_s: 60,
                      product: m.products[0].product, good: 0, reject: 0 };
    pending.push(js.publish(`oee.v1.${m.site}.${m.area}.${m.line}.${m.code}.count`, enc.encode(JSON.stringify(payload))));
    if (pending.length >= 5000) { await Promise.all(pending); pending = []; }
  }
  await Promise.all(pending);
  console.log(`published ${N} in ${((performance.now() - t0) / 1000).toFixed(1)} s; ts ${ts}, seq ${1e12 + run} to ${1e12 + run + N - 1}`);
  await nc.close();
} else if (cmd === "wait") {
  // CPU used by containers (cgroup v2), in cores, over the drain: CPU_CONTAINERS="name=id ..."
  const cg = (process.env.CPU_CONTAINERS ?? "").split(" ").filter(Boolean).map((x) => x.split("="));
  const usage = async () => Object.fromEntries(await Promise.all(cg.map(async ([n, id]) => {
    const t = await Bun.file(`/sys/fs/cgroup/system.slice/docker-${id}.scope/cpu.stat`).text();
    return [n, Number(/usage_usec (\d+)/.exec(t)![1])];
  })));
  let c = await consumer();
  const start = c.pending;
  while (c.pending >= start - 100) { await Bun.sleep(20); c = await consumer(); }   // first progress
  const t0 = performance.now();
  const u0 = await usage();
  const from = c.pending;
  while (c.pending > 50) { await Bun.sleep(20); c = await consumer(); }   // live machines keep a trickle going
  const s = (performance.now() - t0) / 1000;
  const u1 = await usage();
  const cores = Object.fromEntries(cg.map(([n]) => [`${n}_cores`, +((u1[n] - u0[n]) / 1e6 / s).toFixed(2)]));
  console.log(JSON.stringify({ messages: from, seconds: +s.toFixed(2), per_s: Math.round(from / s), ...cores }));
} else {
  console.error("usage: bun bench/drain.ts publish N | wait");
  process.exit(2);
}
