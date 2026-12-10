// The machines, live. Each production line has an edge gateway that publishes its
// machines' lamp changes and part counts over MQTT (QoS 1) to the plant broker.
// A small local UI shows what the machines themselves are showing.
import mqtt, { type MqttClient } from "mqtt";
import { Counter, Machine, loadRegister, loadFeeders, topic, powerTopic, type Color, type Asset, type Cause, type Outage } from "./model";

const MQTT_URL = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const N = Number(process.env.MACHINES ?? 200);
const LIVELY = Number(process.env.LIVELY ?? 20);       // speeds up state changes for a lively demo
const WINDOW_MS = Number(process.env.COUNT_WINDOW_S ?? 15) * 1000;
const DUP_RATE = Number(process.env.DUP_RATE ?? 0.01); // re-publish a message now and then, like a retry
const UI_PORT = Number(process.env.UI_PORT ?? 8081);

const reg = await loadRegister();
const assets = reg.machines.slice(0, N);
const feeders = await loadFeeders();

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
const sent = { state: 0, count: 0, duplicates: 0, malformed: 0, power: 0 };

// Sequence numbers start at boot time (ms) so they keep rising across restarts.
const bootSeq = Date.now();
type Sim = { m: Machine; c: Counter; last: number; timer?: ReturnType<typeof setTimeout>; seq: number };
const sims = new Map<string, Sim>();

// ---------------------------------------------------------------- power (the EMS side)
const outages: Outage[] = [];             // active ones
let emsQuietUntil = 0;                    // demo: the EMS stops reporting
const ems = mqtt.connect(MQTT_URL, { clientId: `ems-${reg.site}`, clean: true, reconnectPeriod: 1000 });
await new Promise<void>((r) => (ems.connected ? r() : ems.once("connect", () => r())));
const emsSeq = new Map<string, number>(feeders.map((f) => [f.code, Date.now()]));

const chainOf = (leaf: string) => {
  const c: string[] = [];
  for (let f = feeders.find((x) => x.code === leaf); f; f = feeders.find((x) => x.code === f!.parent)) c.push(f.code);
  return c;
};
const reading = (feeder: string, t = Date.now()) => {
  const own = outages.find((o) => o.feeder === feeder && o.from <= t && t < o.to);
  if (own) return { energized: false, cause: own.cause as string };
  if (chainOf(feeder).slice(1).some((up) => outages.some((o) => o.feeder === up && o.from <= t && t < o.to)))
    return { energized: false, cause: "UNKNOWN" };
  return { energized: true };
};
const powered = (a: Asset) => reading(a.feeder).energized;

function publishPower(feeder: string) {
  if (Date.now() < emsQuietUntil) return;
  const r = reading(feeder);
  const seq = emsSeq.get(feeder)! + 1;
  emsSeq.set(feeder, seq);
  ems.publish(powerTopic(reg.site, feeder), JSON.stringify({
    schema: "oee.power-state/1", feeder, seq, ts: new Date().toISOString(), energized: r.energized,
    ...(r.energized ? { voltage_v: 400 } : { cause: r.cause, voltage_v: 0 }),
  }), { qos: 1 });
  sent.power++;
}
const powerSnapshot = () => feeders.map((f) => ({ feeder: f.code, name: f.name, ...reading(f.code) }));
const emsHeartbeat = () => { for (const f of feeders) publishPower(f.code); tell("power", { feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil }); };
setInterval(emsHeartbeat, 60_000);

function publish(a: Asset, kind: "state" | "count", payload: object) {
  if (!powered(a)) return;   // a machine without power says nothing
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
  tell("state", { machine: a.code, color: s.m.color, product: s.m.product, ts: payload.ts, seq: payload.seq, topic: topic(a, "state"), payload, powered: true });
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
  if (!powered(s.m.asset)) return;   // dark until power returns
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

// Power goes off on a feeder: every machine below it stops mid-state and goes silent.
function startOutage(feeder: string, cause: Cause, minutes: number) {
  const now = Date.now();
  const affected = [...sims.values()].filter((s) => chainOf(s.m.asset.feeder).includes(feeder) && powered(s.m.asset));
  for (const s of affected) { s.c.advance(s.last, now, s.m.color, s.m.product, publishCount(s)); s.last = now; clearTimeout(s.timer); }
  const o: Outage = { feeder, from: now, to: now + minutes * 60_000, cause };
  outages.push(o);
  for (const f of feeders) if (chainOf(f.code).includes(feeder)) publishPower(f.code);
  for (const s of affected) tell("state", { machine: s.m.asset.code, color: "OFF", powered: false, ts: new Date(now).toISOString() });
  tell("power", { feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil });
  setTimeout(() => endOutage(o), minutes * 60_000);
}
function endOutage(o: Outage) {
  o.to = Date.now();
  outages.splice(outages.indexOf(o), 1);
  for (const f of feeders) if (chainOf(f.code).includes(o.feeder)) publishPower(f.code);
  const now = Date.now();
  for (const s of sims.values()) {
    if (!chainOf(s.m.asset.feeder).includes(o.feeder) || !powered(s.m.asset)) continue;
    s.last = now;
    s.m.restore(now);
    publishState(s, now);   // back online: report the current lamp, as on any reconnect
    schedule(s);
  }
  tell("power", { feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil });
}

// Close count windows on the wall clock.
function countTick() {
  const now = Date.now();
  for (const s of sims.values()) {
    if (!powered(s.m.asset)) { s.last = now; continue; }
    s.c.advance(s.last, now, s.m.color, s.m.product, publishCount(s));
    s.last = now;
    s.c.flush(publishCount(s));
  }
  setTimeout(countTick, WINDOW_MS - (Date.now() % WINDOW_MS));
}
setTimeout(countTick, WINDOW_MS - (Date.now() % WINDOW_MS));
emsHeartbeat();

const COLORS: Color[] = ["GREEN", "YELLOW", "RED", "BLUE", "WHITE", "OFF"];

Bun.serve({
  port: UI_PORT,
  idleTimeout: 60,
  routes: {
    "/": Bun.file(new URL("../public/index.html", import.meta.url).pathname),
    "/api/machines": () =>
      Response.json([...sims.values()].map((s) => ({
        machine: s.m.asset.code, name: s.m.asset.name, area: s.m.asset.area, line: s.m.asset.line,
        color: s.m.color, product: s.m.product, since: new Date(s.m.since).toISOString(), powered: powered(s.m.asset),
      }))),
    "/api/power": () => Response.json({ feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil }),
    // Demo: power events, as the plant would see them.
    "/api/outage": {
      POST: async (req) => {
        const { feeder, cause, minutes } = (await req.json()) as { feeder: string; cause: Cause; minutes: number };
        if (!feeders.some((f) => f.code === feeder) || !["UTILITY", "TRIP", "ISOLATED"].includes(cause))
          return Response.json({ error: "unknown feeder or cause" }, { status: 400 });
        startOutage(feeder, cause, Math.min(60, Math.max(0.5, Number(minutes) || 2)));
        return Response.json({ ok: true });
      },
    },
    "/api/ems-quiet": {
      POST: async (req) => {
        const { minutes } = (await req.json()) as { minutes: number };
        emsQuietUntil = minutes > 0 ? Date.now() + Math.min(120, minutes) * 60_000 : 0;
        if (!minutes) emsHeartbeat();
        tell("power", { feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil });
        return Response.json({ ok: true, until: new Date(emsQuietUntil).toISOString() });
      },
    },
    "/api/stats": () => Response.json({ ...sent, machines: sims.size, lively: LIVELY, broker: MQTT_URL }),
    // Demo: make a machine change colour now, as if an operator pressed a button.
    "/api/force": {
      POST: async (req) => {
        const { machine, color } = (await req.json()) as { machine: string; color: Color };
        const s = sims.get(machine);
        if (!s || !COLORS.includes(color)) return Response.json({ error: "unknown machine or colour" }, { status: 400 });
        if (!powered(s.m.asset)) return Response.json({ error: "the machine has no power" }, { status: 409 });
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
          send("power", { feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil });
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
  await ems.endAsync();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
