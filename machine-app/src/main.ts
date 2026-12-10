// The machines, live. Each production line has an edge gateway that publishes its
// machines' lamp changes and part counts over MQTT (QoS 1) to the plant broker.
// A small local UI shows what the machines themselves are showing.
import mqtt, { type MqttClient } from "mqtt";
import { Counter, Machine, loadRegister, topic, type Color, type Asset } from "./model";

const MQTT_URL = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const N = Number(process.env.MACHINES ?? 200);
const LIVELY = Number(process.env.LIVELY ?? 20);       // speeds up state changes for a lively demo
const WINDOW_MS = Number(process.env.COUNT_WINDOW_S ?? 15) * 1000;
const DUP_RATE = Number(process.env.DUP_RATE ?? 0.01); // re-publish a message now and then, like a retry
const UI_PORT = Number(process.env.UI_PORT ?? 8081);

const reg = await loadRegister();
const assets = reg.machines.slice(0, N);

// One MQTT connection per line, like one edge gateway per line.
const clients = new Map<string, MqttClient>();
for (const line of new Set(assets.map((a) => a.line))) {
  const c = mqtt.connect(MQTT_URL, { clientId: `edge-${reg.site}-${line}`, clean: true, reconnectPeriod: 1000 });
  c.on("error", (e) => console.error(`mqtt ${line}:`, e.message));
  clients.set(line, c);
}
await Promise.all([...clients.values()].map((c) => new Promise<void>((r) => (c.connected ? r() : c.once("connect", () => r())))));
console.log(`machines: ${assets.length} on ${clients.size} edge connections to ${MQTT_URL}`);

// UI listeners (server-sent events from this process, not from the broker).
const ui = new Set<(e: string, d: unknown) => void>();
const tell = (e: string, d: unknown) => { for (const l of ui) l(e, d); };
const sent = { state: 0, count: 0, duplicates: 0, malformed: 0 };

// Sequence numbers start at boot time (ms) so they keep rising across restarts.
const bootSeq = Date.now();
type Sim = { m: Machine; c: Counter; last: number; timer?: ReturnType<typeof setTimeout>; seq: number };
const sims = new Map<string, Sim>();

function publish(a: Asset, kind: "state" | "count", payload: object) {
  const body = JSON.stringify(payload);
  const client = clients.get(a.line)!;
  client.publish(topic(a, kind), body, { qos: 1 });
  if (Math.random() < DUP_RATE) {
    client.publish(topic(a, kind), body, { qos: 1 });
    sent.duplicates++;
  }
  sent[kind]++;
}

function publishState(s: Sim, ts: number) {
  const a = s.m.asset;
  const payload = { schema: "oee.lamp-state/1", machine: a.code, seq: ++s.seq, ts: new Date(ts).toISOString(), color: s.m.color, product: s.m.product };
  publish(a, "state", payload);
  tell("state", { machine: a.code, color: s.m.color, product: s.m.product, ts: payload.ts, seq: payload.seq, topic: topic(a, "state"), payload });
}

function publishCount(s: Sim) {
  return (c: { ts: number; window_s: number; product: string; good: number; reject: number }) => {
    const a = s.m.asset;
    publish(a, "count", { schema: "oee.part-count/1", machine: a.code, seq: ++s.seq, ts: new Date(c.ts).toISOString(),
                          window_s: c.window_s, product: c.product, good: c.good, reject: c.reject });
  };
}

function schedule(s: Sim) {
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    const now = Date.now();
    s.c.advance(s.last, now, s.m.color, s.m.product, publishCount(s));
    s.last = now;
    if (s.m.step(now)) publishState(s, now);
    schedule(s);
  }, Math.max(0, s.m.nextAt() - Date.now()));
}

const t0 = Date.now();
for (const a of assets) {
  const m = new Machine(a, t0 & 0xffff, LIVELY);
  const s: Sim = { m, c: new Counter(m, WINDOW_MS), last: t0, seq: bootSeq };
  sims.set(a.code, s);
  m.start(t0);
  publishState(s, t0);   // on (re)connect every machine reports its current colour
  schedule(s);
}

// Close count windows on the wall clock.
function countTick() {
  const now = Date.now();
  for (const s of sims.values()) {
    s.c.advance(s.last, now, s.m.color, s.m.product, publishCount(s));
    s.last = now;
    s.c.flush(publishCount(s));
  }
  setTimeout(countTick, WINDOW_MS - (Date.now() % WINDOW_MS));
}
setTimeout(countTick, WINDOW_MS - (Date.now() % WINDOW_MS));

const COLORS: Color[] = ["GREEN", "YELLOW", "RED", "BLUE", "WHITE", "OFF"];

Bun.serve({
  port: UI_PORT,
  idleTimeout: 60,
  routes: {
    "/": Bun.file(new URL("../public/index.html", import.meta.url).pathname),
    "/api/machines": () =>
      Response.json([...sims.values()].map((s) => ({
        machine: s.m.asset.code, name: s.m.asset.name, area: s.m.asset.area, line: s.m.asset.line,
        color: s.m.color, product: s.m.product, since: new Date(s.m.since).toISOString(),
      }))),
    "/api/stats": () => Response.json({ ...sent, machines: sims.size, lively: LIVELY, broker: MQTT_URL }),
    // Demo: make a machine change colour now, as if an operator pressed a button.
    "/api/force": {
      POST: async (req) => {
        const { machine, color } = (await req.json()) as { machine: string; color: Color };
        const s = sims.get(machine);
        if (!s || !COLORS.includes(color)) return Response.json({ error: "unknown machine or colour" }, { status: 400 });
        const now = Date.now();
        s.c.advance(s.last, now, s.m.color, s.m.product, publishCount(s));
        s.last = now;
        s.m.force(now, color);
        publishState(s, now);
        schedule(s);
        return Response.json({ ok: true, ts: new Date(now).toISOString() });
      },
    },
    // Demo: publish a message that breaks the contract. It should land in the dead-letter stream.
    "/api/malformed": {
      POST: () => {
        const a = assets[0];
        clients.get(a.line)!.publish(topic(a, "state"),
          JSON.stringify({ schema: "oee.lamp-state/1", machine: a.code, seq: 1, ts: new Date().toISOString(), color: "PURPLE" }), { qos: 1 });
        sent.malformed++;
        return Response.json({ ok: true });
      },
    },
    "/api/events": (req) => {
      let send: (e: string, d: unknown) => void;
      const stream = new ReadableStream({
        start(ctl) {
          const enc = new TextEncoder();
          send = (e, d) => ctl.enqueue(enc.encode(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`));
          ui.add(send);
          send("stats", { ...sent, machines: sims.size, lively: LIVELY, broker: MQTT_URL });
          // Publisher counters go out on the same stream every few seconds: nothing on the page polls.
          const ka = setInterval(() => send("stats", { ...sent, machines: sims.size, lively: LIVELY, broker: MQTT_URL }), 5_000);
          req.signal.addEventListener("abort", () => { ui.delete(send); clearInterval(ka); });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    },
  },
});
console.log(`machine UI on :${UI_PORT}`);

const stop = async () => {
  for (const c of clients.values()) await c.endAsync();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
