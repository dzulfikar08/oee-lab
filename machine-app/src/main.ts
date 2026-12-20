// The machines, live.
//   MODE=gateway  each machine is a PLC with a Modbus TCP register image; the Rust edge gateway
//                 polls the registers and publishes the contract messages (the realistic set-up).
//   MODE=direct   each line publishes its machines' messages over MQTT itself (no gateway).
// Operators enter stop reasons on the line HMI, which publishes them over MQTT in both modes.
// The EMS (power meters) also lives here. A small local UI shows what the machines show.
import mqtt, { type MqttClient } from "mqtt";
import { ServerTCP } from "modbus-serial";
import { Counter, Machine, Operator, loadRegister, loadFeeders, loadCatalogue, topic, powerTopic, type Color, type Asset, type Cause, type Outage } from "./model";
import { connectCfx, CFX_STATE, timeSpan } from "./cfx";

const MQTT_URL = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const N = Number(process.env.MACHINES ?? 200);
const LIVELY = Number(process.env.LIVELY ?? 20); // speeds up state changes for a lively demo
const MODE = (process.env.MODE ?? "direct") as "direct" | "gateway";
const MODBUS_PORT = Number(process.env.MODBUS_PORT ?? 5020);
// With a gateway the PLC counters tick every second and the gateway windows them.
const WINDOW_MS = Number(process.env.COUNT_WINDOW_S ?? (MODE === "gateway" ? 1 : 15)) * 1000;
const DUP_RATE = Number(process.env.DUP_RATE ?? 0.01); // re-publish a message now and then, like a retry
const UI_PORT = Number(process.env.UI_PORT ?? 8081);
const GATEWAY_STATUS_URL = process.env.GATEWAY_STATUS_URL ?? "http://localhost:8082/";
// Machines with a CFX handle in the asset register (the SMT area) are CFX endpoints instead.
const CFX_URL = process.env.CFX_URL ?? "amqp://oee:oee@localhost:5672";

const reg = await loadRegister();
const assets = reg.machines.slice(0, N);
const feeders = await loadFeeders();

// Direct mode: one MQTT connection per line, like one edge gateway per line.
const clients = new Map<string, MqttClient>();
if (MODE === "direct") {
  for (const line of new Set(assets.map((a) => a.line))) {
    const c = mqtt.connect(MQTT_URL, { clientId: `edge-${reg.site}-${line}`, clean: true, reconnectPeriod: 1000 });
    c.on("error", (e) => console.error(`mqtt ${line}:`, e.message));
    clients.set(line, c);
  }
}
// The operator HMI: stop reasons (and the malformed-message demo).
const hmi = mqtt.connect(MQTT_URL, { clientId: `hmi-${reg.site}`, clean: true, reconnectPeriod: 1000 });
await Promise.all([...clients.values(), hmi].map((c) => new Promise<void>((r) => (c.connected ? r() : c.once("connect", () => r())))));
console.log(
  MODE === "direct"
    ? `machines: ${assets.length} on ${clients.size} edge connections to ${MQTT_URL}`
    : `machines: ${assets.length} PLCs on Modbus TCP :${MODBUS_PORT} (unit id = machine number), for the edge gateway`,
);

const operator = new Operator(await loadCatalogue());
const cfxMachines = assets.filter((a) => a.cfx);
const cfx = cfxMachines.length ? await connectCfx(CFX_URL, reg.site) : null;
if (cfx) console.log(`CFX endpoints: ${cfxMachines.length} machines on ${new URL(CFX_URL).host}, exchange cfx`);

// UI listeners (server-sent events from this process, not from the broker).
const ui = new Set<(e: string, d: unknown) => void>();
const tell = (e: string, d: unknown) => {
  for (const l of ui) l(e, d);
};
const sent = { state: 0, count: 0, duplicates: 0, malformed: 0, power: 0, reason: 0, cfx: 0 };

// Sequence numbers start at boot time (ms) so they keep rising across restarts.
const bootSeq = Date.now();
// The PLC register image a gateway reads (see edge-gateway/README.md for the map).
type Plc = { lamp: number; product: number; good: number; reject: number; rework: number; changeTs: number; changes: number };
type Sim = {
  m: Machine;
  c: Counter;
  last: number;
  timer?: ReturnType<typeof setTimeout>;
  seq: number;
  plc: Plc;
  stopTs: number;
  reasonSeq: number;
  cfxState?: { code: number; since: number };
  recipe?: string;
};
const LAMP_CODE: Record<Color, number> = { OFF: 0, GREEN: 1, YELLOW: 2, RED: 3, BLUE: 4, WHITE: 5 };
const sims = new Map<string, Sim>();

// ---------------------------------------------------------------- power (the EMS side)
const outages: Outage[] = []; // active ones
let emsQuietUntil = 0; // demo: the EMS stops reporting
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
  if (
    chainOf(feeder)
      .slice(1)
      .some((up) => outages.some((o) => o.feeder === up && o.from <= t && t < o.to))
  )
    return { energized: false, cause: "UNKNOWN" };
  return { energized: true };
};
const powered = (a: Asset) => reading(a.feeder).energized;

function publishPower(feeder: string) {
  if (Date.now() < emsQuietUntil) return;
  const r = reading(feeder);
  const seq = emsSeq.get(feeder)! + 1;
  emsSeq.set(feeder, seq);
  ems.publish(
    powerTopic(reg.site, feeder),
    JSON.stringify({
      schema: "oee.power-state/1",
      feeder,
      seq,
      ts: new Date().toISOString(),
      energized: r.energized,
      ...(r.energized ? { voltage_v: 400 } : { cause: r.cause, voltage_v: 0 }),
    }),
    { qos: 1 },
  );
  sent.power++;
}
const powerSnapshot = () => feeders.map((f) => ({ feeder: f.code, name: f.name, ...reading(f.code) }));
const emsHeartbeat = () => {
  for (const f of feeders) publishPower(f.code);
  tell("power", { feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil });
};
setInterval(emsHeartbeat, 60_000);

function publish(a: Asset, kind: "state" | "count", payload: object) {
  if (!powered(a)) return; // a machine without power says nothing
  if (a.cfx) return; // a CFX endpoint reports through cfxState / cfxWork
  if (MODE === "gateway") return; // the gateway reads the PLC instead
  const body = JSON.stringify(payload);
  const client = clients.get(a.line)!;
  client.publish(topic(a, kind), body, { qos: 1 });
  if (Math.random() < DUP_RATE) {
    client.publish(topic(a, kind), body, { qos: 1 });
    sent.duplicates++;
  }
  sent[kind]++;
}

function publishState(s: Sim, ts: number, restart = false) {
  const a = s.m.asset;
  const payload = { schema: "oee.lamp-state/1", machine: a.code, seq: ++s.seq, ts: new Date(ts).toISOString(), color: s.m.color, product: s.m.product };
  s.plc.lamp = LAMP_CODE[s.m.color];
  s.plc.product = Math.max(
    0,
    a.products.findIndex((p) => p.product === s.m.product),
  );
  s.plc.changeTs = ts;
  s.plc.changes = (s.plc.changes + 1) & 0xffff;
  s.stopTs = ts;
  publish(a, "state", payload);
  cfxState(s, ts);
  if (s.m.color !== "GREEN" && !s.m.scheduleImposed && !restart) operatorEntersReason(s, ts, s.m.color);
  tell("state", { machine: a.code, color: s.m.color, product: s.m.product, ts: payload.ts, seq: payload.seq, topic: topic(a, "state"), payload, powered: true });
}

function publishCount(s: Sim) {
  return (c: { ts: number; window_s: number; product: string; good: number; reject: number; rework: number }) => {
    const a = s.m.asset;
    s.plc.good = (s.plc.good + c.good) >>> 0;
    s.plc.reject = (s.plc.reject + c.reject) >>> 0;
    s.plc.rework = (s.plc.rework + c.rework) >>> 0;
    publish(a, "count", {
      schema: "oee.part-count/1",
      machine: a.code,
      seq: ++s.seq,
      ts: new Date(c.ts).toISOString(),
      window_s: c.window_s,
      product: c.product,
      good: c.good,
      reject: c.reject,
      rework: c.rework,
    });
    cfxWork(s, c);
  };
}

// ---------------------------------------------------------------- CFX endpoints (SMT)
// The recipe first when the product changed, then the station state (SEMI E10 code).
function cfxState(s: Sim, ts: number) {
  const a = s.m.asset;
  if (!cfx || !a.cfx || !powered(a)) return;
  if (s.recipe !== s.m.product) {
    s.recipe = s.m.product;
    const p = a.products.find((x) => x.product === s.m.product);
    cfx.send(
      a.cfx,
      "CFX.Production.RecipeActivated",
      { RecipeName: s.m.product, Revision: "1", Lane: 1, Stage: null, ExpectedCycleTime: p?.nominal_cycle_s ?? 0, ExpectedUnitsPerWorkTransaction: 1 },
      ts,
    );
    sent.cfx++;
  }
  const code = CFX_STATE[s.m.color];
  const old = s.cfxState ?? { code, since: ts };
  const body = { OldState: old.code, OldStateDuration: timeSpan(ts - old.since), NewState: code, RelatedFault: null };
  cfx.send(a.cfx, "CFX.ResourcePerformance.StationStateChanged", body, ts);
  if (Math.random() < DUP_RATE) {
    cfx.send(a.cfx, "CFX.ResourcePerformance.StationStateChanged", body, ts);
    sent.duplicates++;
  }
  s.cfxState = { code, since: ts };
  sent.cfx++;
}
// Work finished in a counting window: one WorkCompleted, a unit per part, Pass or Fail.
// (CFX has no rework count here; reworked parts are not reported for CFX machines.)
function cfxWork(s: Sim, c: { ts: number; good: number; reject: number }) {
  const a = s.m.asset;
  if (!cfx || !a.cfx || !powered(a) || c.good + c.reject === 0) return;
  const tx = crypto.randomUUID();
  const units = [...Array(c.good).fill("Pass"), ...Array(c.reject).fill("Fail")].map((status, i) => ({
    UnitIdentifier: `${a.code}-${tx.slice(0, 8)}-${i + 1}`,
    PositionNumber: i + 1,
    PositionName: null,
    X: 0,
    Y: 0,
    Rotation: 0,
    FlipX: false,
    FlipY: false,
    Status: status,
  }));
  const body = { TransactionID: tx, Result: c.good ? "Completed" : "Failed", PrimaryIdentifier: null, HermesIdentifier: null, UnitCount: units.length, Units: units, PerformanceImpacts: [] };
  cfx.send(a.cfx, "CFX.Production.WorkCompleted", body, c.ts);
  if (Math.random() < DUP_RATE) {
    cfx.send(a.cfx, "CFX.Production.WorkCompleted", body, c.ts);
    sent.duplicates++;
  }
  sent.cfx++;
}

// ---------------------------------------------------------------- stop reasons (the HMI)
function publishReason(s: Sim, stopTs: number, r: { reason: string; failure?: { mode: string; mechanism: string; cause?: string }; item?: string; note?: string }) {
  const a = s.m.asset;
  const payload = { schema: "oee.stop-reason/1", machine: a.code, seq: ++s.reasonSeq, ts: new Date().toISOString(), stop_ts: new Date(stopTs).toISOString(), ...r };
  hmi.publish(topic(a, "reason"), JSON.stringify(payload), { qos: 1 });
  sent.reason++;
  tell("reason", payload);
}
// Somebody walks up a little later and picks a reason, for most stops; maintenance adds the cause later.
function operatorEntersReason(s: Sim, stopTs: number, color: Color) {
  const r = operator.reasonFor(s.m.asset, color, Math.random);
  if (!r) return;
  setTimeout(
    () => {
      if (!powered(s.m.asset)) return;
      publishReason(s, stopTs, r);
      if (r.failure && Math.random() < 0.6) setTimeout(() => publishReason(s, stopTs, { ...r, failure: { ...r.failure!, cause: operator.causeFor(Math.random) } }), (30 + Math.random() * 90) * 1000);
    },
    (3 + Math.random() * 27) * 1000 * (20 / Math.max(1, LIVELY)),
  );
}

function schedule(s: Sim) {
  clearTimeout(s.timer);
  if (!powered(s.m.asset)) return; // dark until power returns
  s.timer = setTimeout(
    () => {
      const now = Date.now();
      s.c.advance(s.last, now, s.m.color, s.m.product, publishCount(s));
      s.last = now;
      if (s.m.step(now)) publishState(s, now);
      schedule(s);
    },
    Math.max(0, s.m.nextAt() - Date.now()),
  );
}

const t0 = Date.now();
for (const a of assets) {
  const m = new Machine(a, t0 & 0xffff, LIVELY);
  const s: Sim = { m, c: new Counter(m, WINDOW_MS), last: t0, seq: bootSeq, stopTs: t0, reasonSeq: bootSeq, plc: { lamp: 0, product: 0, good: 0, reject: 0, rework: 0, changeTs: t0, changes: 0 } };
  sims.set(a.code, s);
  m.start(t0);
  publishState(s, t0); // on (re)connect every machine reports its current colour
  schedule(s);
}

// Power goes off on a feeder: every machine below it stops mid-state and goes silent.
function startOutage(feeder: string, cause: Cause, minutes: number) {
  const now = Date.now();
  const affected = [...sims.values()].filter((s) => chainOf(s.m.asset.feeder).includes(feeder) && powered(s.m.asset));
  for (const s of affected) {
    s.c.advance(s.last, now, s.m.color, s.m.product, publishCount(s));
    s.last = now;
    clearTimeout(s.timer);
  }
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
    publishState(s, now, true); // back online: report the current lamp, as on any reconnect
    schedule(s);
  }
  tell("power", { feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil });
}

// Close count windows on the wall clock.
function countTick() {
  const now = Date.now();
  for (const s of sims.values()) {
    if (!powered(s.m.asset)) {
      s.last = now;
      continue;
    }
    s.c.advance(s.last, now, s.m.color, s.m.product, publishCount(s));
    s.last = now;
    s.c.flush(publishCount(s));
  }
  setTimeout(countTick, WINDOW_MS - (Date.now() % WINDOW_MS));
}
setTimeout(countTick, WINDOW_MS - (Date.now() % WINDOW_MS));
emsHeartbeat();

const COLORS: Color[] = ["GREEN", "YELLOW", "RED", "BLUE", "WHITE", "OFF"];

// The gateway's own status, fetched here and pushed to the panel with the other counters.
let gatewayStatus: unknown = null;
if (MODE === "gateway")
  setInterval(async () => {
    try {
      gatewayStatus = await (await fetch(GATEWAY_STATUS_URL, { signal: AbortSignal.timeout(1000) })).json();
    } catch {
      gatewayStatus = { unreachable: true };
    }
  }, 5_000);

// ---------------------------------------------------------------- the PLCs, on Modbus TCP
// Holding registers per unit (unit id = position in the asset register + 1):
//   0 lamp (0 off, 1 green, 2 yellow, 3 red, 4 blue, 5 white)   1 product index
//   2-3 good parts (u32)   4-5 rejects (u32)   6-9 last lamp change, ms since epoch (u64)
//   10 lamp change counter (u16)   11-12 rework (u32)
// A PLC without power does not answer: exception 0x0B (gateway target failed to respond).
const byUnit = [...sims.values()];
if (MODE === "gateway") {
  const words = (v: number, n: number) => {
    const out: number[] = [];
    let x = BigInt(Math.max(0, Math.floor(v)));
    for (let i = 0; i < n; i++) {
      out.unshift(Number(x & 0xffffn));
      x >>= 16n;
    }
    return out;
  };
  new ServerTCP(
    {
      getMultipleHoldingRegisters: (addr: number, length: number, unitID: number) => {
        const s = byUnit[unitID - 1];
        if (!s) throw { modbusErrorCode: 0x0b, msg: "no such unit" };
        if (!powered(s.m.asset)) throw { modbusErrorCode: 0x0b, msg: "no power" };
        const p = s.plc;
        const image = [p.lamp, p.product, ...words(p.good, 2), ...words(p.reject, 2), ...words(p.changeTs, 4), p.changes, ...words(p.rework, 2)];
        if (addr + length > image.length) throw { modbusErrorCode: 0x02, msg: "illegal address" };
        return image.slice(addr, addr + length);
      },
      getHoldingRegister: (addr: number, unitID: number) => {
        const s = byUnit[unitID - 1];
        if (!s || !powered(s.m.asset)) throw { modbusErrorCode: 0x0b, msg: "no power" };
        return 0;
      },
    } as any,
    { host: "0.0.0.0", port: MODBUS_PORT, unitID: 255, debug: false },
  );
  console.log(`Modbus TCP on :${MODBUS_PORT}`);
}

Bun.serve({
  port: UI_PORT,
  idleTimeout: 60,
  routes: {
    "/": Bun.file(new URL("../public/index.html", import.meta.url).pathname),
    "/api/machines": () =>
      Response.json(
        [...sims.values()].map((s) => ({
          machine: s.m.asset.code,
          name: s.m.asset.name,
          area: s.m.asset.area,
          line: s.m.asset.line,
          color: s.m.color,
          product: s.m.product,
          since: new Date(s.m.since).toISOString(),
          powered: powered(s.m.asset),
          stop_ts: new Date(s.stopTs).toISOString(),
        })),
      ),
    "/api/power": () => Response.json({ feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil }),
    // Demo: power events, as the plant would see them.
    "/api/outage": {
      POST: async (req) => {
        const { feeder, cause, minutes } = (await req.json()) as { feeder: string; cause: Cause; minutes: number };
        if (!feeders.some((f) => f.code === feeder) || !["UTILITY", "TRIP", "ISOLATED"].includes(cause)) return Response.json({ error: "unknown feeder or cause" }, { status: 400 });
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
    "/api/catalogue": async () => Response.json(await loadCatalogue()),
    // The operator gives a reason for the machine's current stop.
    "/api/reason": {
      POST: async (req) => {
        const b = (await req.json()) as { machine: string; reason: string; mode?: string; mechanism?: string; cause?: string; item?: string; note?: string };
        const s = sims.get(b.machine);
        if (!s) return Response.json({ error: "unknown machine" }, { status: 400 });
        if (s.m.color === "GREEN") return Response.json({ error: "the machine is running: no stop to explain" }, { status: 409 });
        publishReason(s, s.stopTs, {
          reason: b.reason,
          ...(b.mode && b.mechanism ? { failure: { mode: b.mode, mechanism: b.mechanism, ...(b.cause ? { cause: b.cause } : {}) } } : {}),
          ...(b.item ? { item: b.item.slice(0, 60) } : {}),
          ...(b.note ? { note: b.note.slice(0, 200) } : {}),
        });
        return Response.json({ ok: true });
      },
    },
    "/api/stats": () => Response.json({ ...sent, machines: sims.size, lively: LIVELY, broker: MQTT_URL, mode: MODE }),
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
        (clients.get(a.line) ?? hmi).publish(topic(a, "state"), JSON.stringify({ schema: "oee.lamp-state/1", machine: a.code, seq: 1, ts: new Date().toISOString(), color: "PURPLE" }), { qos: 1 });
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
          send("stats", { ...sent, machines: sims.size, lively: LIVELY, broker: MQTT_URL, mode: MODE });
          send("power", { feeders: powerSnapshot(), emsQuiet: Date.now() < emsQuietUntil });
          // Publisher counters go out on the same stream every few seconds: nothing on the page polls.
          const ka = setInterval(() => send("stats", { ...sent, machines: sims.size, lively: LIVELY, broker: MQTT_URL, mode: MODE, gateway: gatewayStatus }), 5_000);
          req.signal.addEventListener("abort", () => {
            ui.delete(send);
            clearInterval(ka);
          });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    },
  },
});
console.log(`machine UI on :${UI_PORT}`);

const stop = async () => {
  for (const c of clients.values()) await c.endAsync();
  await hmi.endAsync();
  await ems.endAsync();
  cfx?.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
