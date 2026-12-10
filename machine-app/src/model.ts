// A small, deterministic model of a machine with a five-colour tower lamp.
// The same model drives the live simulator and the history backfill.
import { join } from "node:path";

export const CONTRACT_DIR = process.env.CONTRACT_DIR ?? join(import.meta.dir, "../../contract");

export type Color = "GREEN" | "YELLOW" | "RED" | "BLUE" | "WHITE" | "OFF";
export type Asset = {
  code: string; name: string; site: string; area: string; line: string; feeder: string;
  products: { product: string; nominal_cycle_s: number }[];
};
export type Register = { site: string; timezone: string; machines: Asset[] };

export const loadRegister = async (): Promise<Register> =>
  Bun.file(join(CONTRACT_DIR, "assets/plant-sg01.json")).json();

export const topic = (a: Asset, kind: "state" | "count") => `oee/v1/${a.site}/${a.area}/${a.line}/${a.code}/${kind}`;

// Small seeded RNG (mulberry32) so a machine behaves the same on every run.
export function rng(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
export const hash = (s: string) => [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261) >>> 0;
const exp = (r: () => number, mean: number) => -Math.log(1 - r()) * mean;
const logn = (r: () => number, mean: number, sigma = 0.8) => {
  const z = Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  return mean * Math.exp(sigma * z - (sigma * sigma) / 2);
};

const H = 3_600_000;
const TZ_OFFSET = 8 * H;   // Asia/Singapore, no daylight saving

// Production schedule per line. Outside it the lamp is WHITE (no order) or OFF (plant closed).
type Pattern = "3x6" | "2x5" | "3x7";
function scheduled(pattern: Pattern, t: number): Color | null {
  const local = new Date(t + TZ_OFFSET);
  const shiftDay = new Date(t + TZ_OFFSET - 6 * H);          // production day starts 06:00
  const dow = shiftDay.getUTCDay();                           // 0 = Sunday
  const shift = Math.floor(((local.getUTCHours() + 18) % 24) / 8) + 1;   // 1: 06-14, 2: 14-22, 3: 22-06
  if (pattern === "3x7") return null;
  if (dow === 0) return "OFF";
  if (pattern === "2x5") {
    if (dow === 6) return "WHITE";
    if (shift === 3) return "WHITE";
  }
  return null;
}
// Next hour boundary at which the schedule may change.
const nextBoundary = (t: number) => Math.floor(t / H) * H + H;

export type Transition = { ts: number; color: Color; product: string };

export class Machine {
  readonly r: () => number;
  readonly pattern: Pattern;
  readonly reliability: number;   // < 1 breaks down more often
  readonly speed: number;         // actual speed / nominal
  readonly rejectRate: number;
  color: Color = "GREEN";
  product: string;
  since = 0;                      // when the colour last changed
  private until = 0;              // when the current state ends on its own
  seq = 0;

  constructor(readonly asset: Asset, seed = 1, private lively = 1) {
    // Personality depends only on the asset, so a machine is the same in history and live.
    const p = rng(hash(asset.code));
    const lr = rng(hash(asset.line))();
    this.pattern = lr < 0.45 ? "3x6" : lr < 0.8 ? "2x5" : "3x7";
    this.reliability = 0.45 + p() * 0.8;
    this.speed = 0.86 + p() * 0.12;
    this.rejectRate = 0.004 + p() ** 2 * 0.04;
    this.r = rng(hash(asset.code) ^ seed);
    this.product = asset.products[0].product;
  }

  cycleS() {
    return this.asset.products.find((p) => p.product === this.product)!.nominal_cycle_s / this.speed;
  }

  private dwell(c: Color): number {
    const m = 60_000 / this.lively;
    switch (c) {
      case "GREEN": return exp(this.r, 38 * this.reliability) * m;
      case "YELLOW": return logn(this.r, 3.5, 0.6) * m;
      case "RED": return logn(this.r, 38 / Math.sqrt(this.reliability), 0.9) * m;
      case "BLUE": return logn(this.r, 28, 0.4) * m;
      case "WHITE": return logn(this.r, 55, 0.7) * m;
      default: return 30 * m;
    }
  }

  private afterGreen(): Color {
    const x = this.r();
    return x < 0.66 ? "YELLOW" : x < 0.8 ? "RED" : x < 0.93 ? "BLUE" : "WHITE";
  }

  private imposed = false;        // colour set by the schedule, not by the machine
  private checked = 0;

  // Start at time t in a plausible state.
  start(t: number): Transition {
    const s = scheduled(this.pattern, t);
    this.color = s ?? "GREEN";
    this.imposed = s !== null;
    this.since = this.checked = t;
    this.until = s ? nextBoundary(t) : t + this.dwell("GREEN");
    return { ts: t, color: this.color, product: this.product };
  }

  // When to call step() next: the state's natural end, or the next hour to follow the schedule.
  nextAt() {
    return Math.min(this.until, nextBoundary(this.checked));
  }

  // Advance to time t. Returns a transition if the colour changed.
  step(t: number): Transition | null {
    const s = scheduled(this.pattern, t);
    const prev = this.color;
    this.checked = t;
    if (s) {
      this.color = s;
      this.imposed = true;
      this.until = nextBoundary(t);
    } else if (this.imposed) {          // the schedule just opened
      this.imposed = false;
      this.color = "GREEN";
      this.until = t + this.dwell("GREEN");
    } else if (t >= this.until) {
      if (prev === "GREEN") {
        this.color = this.afterGreen();
        if (this.color === "BLUE") {   // changeover to another product
          const ps = this.asset.products;
          this.product = ps[Math.floor(this.r() * ps.length)].product;
        }
      } else {
        this.color = "GREEN";
      }
      this.until = t + this.dwell(this.color);
    }
    if (this.color === prev) return null;
    this.since = t;
    return { ts: t, color: this.color, product: this.product };
  }

  // Power came back after an outage: the machine restarts with its alarm lamp on, unless
  // the schedule says it should not be producing.
  restore(t: number): Transition {
    const s = scheduled(this.pattern, t);
    this.checked = t;
    if (s) { this.color = s; this.imposed = true; this.until = nextBoundary(t); }
    else { this.color = "RED"; this.imposed = false; this.until = t + logn(this.r, 6, 0.5) * 60_000 / this.lively; }
    this.since = t;
    return { ts: t, color: this.color, product: this.product };
  }

  // Force a colour (demo button on the machine UI).
  force(t: number, c: Color): Transition {
    this.color = c;
    this.imposed = false;
    this.since = t;
    this.until = t + this.dwell(c);
    return { ts: t, color: c, product: this.product };
  }

  // Parts made in `runS` seconds of running.
  parts(runS: number, carry: { f: number }) {
    const made = runS / this.cycleS() + carry.f;
    const total = Math.floor(made);
    carry.f = made - total;
    let reject = 0;
    for (let i = 0; i < total; i++) if (this.r() < this.rejectRate) reject++;
    return { good: total - reject, reject };
  }
}

export type CountMsg = { ts: number; window_s: number; product: string; good: number; reject: number };

// Turns running time into part-count messages, one per wall-clock-aligned window.
export class Counter {
  private win = -1;
  private runS = 0;
  private product = "";
  private carry = { f: 0 };
  constructor(private m: Machine, private windowMs: number) {}

  // The machine showed `color` from a to b.
  advance(a: number, b: number, color: Color, product: string, emit: (c: CountMsg) => void) {
    let t = a;
    while (t < b) {
      const w = Math.floor(t / this.windowMs) * this.windowMs;
      if (w !== this.win || product !== this.product) {
        this.flush(emit);
        this.win = w;
        this.product = product;
      }
      const e = Math.min(b, w + this.windowMs);
      if (color === "GREEN") this.runS += (e - t) / 1000;
      t = e;
    }
  }

  flush(emit: (c: CountMsg) => void) {
    if (this.win >= 0 && this.runS > 0) {
      const { good, reject } = this.m.parts(this.runS, this.carry);
      if (good + reject > 0)
        emit({ ts: this.win, window_s: this.windowMs / 1000, product: this.product, good, reject });
    }
    this.runS = 0;
    this.win = -1;
  }
}

// ---------------------------------------------------------------- power
// The plant's electrical side, as an energy monitoring system (EMS) would measure it.
export type Feeder = { code: string; name: string; parent: string | null };
export type Cause = "UTILITY" | "TRIP" | "ISOLATED";
export type Outage = { feeder: string; from: number; to: number; cause: Cause };

export const loadFeeders = async (): Promise<Feeder[]> =>
  ((await Bun.file(join(CONTRACT_DIR, "assets/plant-sg01.json")).json()) as { feeders: Feeder[] }).feeders;

export const powerTopic = (site: string, feeder: string) => `oee/v1/${site}/energy/ems/${feeder}/power`;

// Outages over a period, seeded: utility outages (about two a month, minutes to two hours),
// breaker trips on a panel (about one a month in the plant), and a planned isolation of one
// panel on the first Sunday morning of each month.
export function outageSchedule(feeders: Feeder[], from: number, to: number, seed = 7): Outage[] {
  const r = rng(seed);
  const out: Outage[] = [];
  const panels = feeders.filter((f) => f.parent);
  const incomer = feeders.find((f) => !f.parent)!;
  const DAY = 24 * H;
  for (let t = from; t < to; ) {
    t += exp(r, 15 * DAY);
    if (t >= to) break;
    out.push({ feeder: incomer.code, from: Math.floor(t / 1000) * 1000, to: Math.floor((t + logn(r, 25, 0.8) * 60_000) / 1000) * 1000, cause: "UTILITY" });
  }
  for (let t = from; t < to; ) {
    t += exp(r, 30 * DAY);
    if (t >= to) break;
    const p = panels[Math.floor(r() * panels.length)];
    out.push({ feeder: p.code, from: Math.floor(t / 1000) * 1000, to: Math.floor((t + logn(r, 15, 0.7) * 60_000) / 1000) * 1000, cause: "TRIP" });
  }
  for (let d = new Date(from); d.getTime() < to; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
    const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
    while (first.getUTCDay() !== 0) first.setUTCDate(first.getUTCDate() + 1);
    const start = first.getTime();   // 00:00 UTC is 08:00 Singapore time
    if (start < from || start >= to) continue;
    const p = panels[first.getUTCMonth() % panels.length];
    out.push({ feeder: p.code, from: start, to: start + 4 * H, cause: "ISOLATED" });
  }
  return out.sort((a, b) => a.from - b.from);
}

// Intervals in which a machine on `leaf` has no power (its panel or anything upstream is dead).
export function deadIntervals(feeders: Feeder[], outages: Outage[], leaf: string): { from: number; to: number }[] {
  const chain = new Set<string>();
  for (let f: Feeder | undefined = feeders.find((x) => x.code === leaf); f; f = feeders.find((x) => x.code === f!.parent)) chain.add(f.code);
  const iv = outages.filter((o) => chain.has(o.feeder)).map((o) => ({ from: o.from, to: o.to })).sort((a, b) => a.from - b.from);
  const merged: { from: number; to: number }[] = [];
  for (const i of iv) {
    const last = merged[merged.length - 1];
    if (last && i.from <= last.to) last.to = Math.max(last.to, i.to); else merged.push({ ...i });
  }
  return merged;
}

// What the EMS meter on `feeder` reads at time t: dead with its own cause, dead because a
// feeder upstream is dead (the meter only sees no voltage: UNKNOWN), or energized.
export function feederReading(feeders: Feeder[], outages: Outage[], feeder: string, t: number): { energized: boolean; cause?: string } {
  const own = outages.find((o) => o.feeder === feeder && o.from <= t && t < o.to);
  if (own) return { energized: false, cause: own.cause };
  for (let f = feeders.find((x) => x.code === feeder); f?.parent; f = feeders.find((x) => x.code === f!.parent)) {
    if (outages.some((o) => o.feeder === f!.parent && o.from <= t && t < o.to)) return { energized: false, cause: "UNKNOWN" };
  }
  return { energized: true };
}
