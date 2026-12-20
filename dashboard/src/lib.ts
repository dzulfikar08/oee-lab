import { createQuery } from "@tanstack/solid-query";
import { createMemo, createSignal } from "solid-js";
import { api, type LiveState, type TimeClass } from "./api";
import type { LiveMap, PowerMap, ReasonMap } from "./live";

import { plant } from "./site";

// The plant's timezone (main.tsx reads it before this module loads).
export const TZ = plant.timezone;

export const useMeta = () => createQuery(() => ({ queryKey: ["meta"], queryFn: api.meta, staleTime: Infinity }));
export const useDefinitions = () => createQuery(() => ({ queryKey: ["definitions"], queryFn: api.definitions, staleTime: 60_000 }));
export const useNow = () => createQuery(() => ({ queryKey: ["now"], queryFn: api.now, staleTime: 5 * 60_000, refetchInterval: false }));
export const useLive = () =>
  createQuery(() => ({
    queryKey: ["live"],
    queryFn: async () => {
      const { states } = await api.live();
      const m: LiveMap = {};
      for (const s of states) m[s.machine_id] = s;
      return m;
    },
    staleTime: Infinity,
  }));

export const usePower = () =>
  createQuery(() => ({
    queryKey: ["power"],
    queryFn: async () => {
      const { power } = await api.live();
      const m: PowerMap = {};
      for (const p of power) m[p.feeder_id] = p;
      return m;
    },
    staleTime: Infinity,
  }));

export const useReasons = () =>
  createQuery(() => ({
    queryKey: ["reasons"],
    queryFn: async () => {
      const { reasons } = await api.live();
      const m: ReasonMap = {};
      for (const r of reasons) m[r.machine_id] = r;
      return m;
    },
    staleTime: Infinity,
  }));

export const useCounts = () => createQuery(() => ({ queryKey: ["counts"], queryFn: async () => (await api.live()).counts, staleTime: Infinity }));

// A shared one-second clock for "time since" and EMS staleness.
const [clock, setClock] = createSignal(Date.now());
setInterval(() => setClock(Date.now()), 1000);
export { clock };

export type MachinePower =
  | { kind: "on" } // EMS: energized
  | { kind: "off"; supplyId: number; feeder: string; since: string } // EMS: no power, cause from the highest dead feeder
  | { kind: "unknown"; lastSeen: string | null }; // no fresh EMS data: the lamp decides

// What the EMS says about each machine's supply right now. Same rule as the reports: a dead
// feeder upstream wins; a report is trusted for ems_stale_after, then it is "unknown".
export function useMachinePower() {
  const meta = useMeta();
  const power = usePower();
  return createMemo(() => {
    const m = meta.data;
    const p = power.data ?? {};
    const now = clock();
    const out = new Map<number, MachinePower>();
    if (!m) return out;
    const stale = (m.plant.ems_stale_after_s ?? 900) * 1000;
    const byId = new Map(m.feeders.map((f) => [f.id, f]));
    const chain = (id: number) => {
      const c = [];
      for (let f = byId.get(id); f; f = f.parent_id ? byId.get(f.parent_id) : undefined) c.push(f);
      return c;
    };
    const judged = new Map<number, MachinePower>();
    for (const f of m.feeders) {
      const c = chain(f.id);
      const reports = c.map((x) => ({ f: x, r: p[x.id] && now - Date.parse(p[x.id].ts) <= stale ? p[x.id] : undefined }));
      const dead = [...reports].reverse().find((x) => x.r && x.r.supply_id !== 1);
      if (dead) judged.set(f.id, { kind: "off", supplyId: dead.r!.supply_id, feeder: dead.f.code, since: dead.r!.ts });
      else if (reports.every((x) => x.r)) judged.set(f.id, { kind: "on" });
      else
        judged.set(f.id, {
          kind: "unknown",
          lastSeen:
            reports
              .map((x) => p[x.f.id]?.ts)
              .filter(Boolean)
              .sort()[0] ?? null,
        });
    }
    for (const mc of m.machines) out.set(mc.id, mc.feeder_id ? judged.get(mc.feeder_id)! : { kind: "unknown", lastSeen: null });
    return out;
  });
}

// Lookups that turn IDs into labels, with the definitions that are valid now.
export function useLabels() {
  const meta = useMeta();
  const defs = useDefinitions();
  return createMemo(() => {
    const m = meta.data;
    const d = defs.data;
    const color = new Map(m?.colors.map((c) => [c.id, c]) ?? []);
    const state = new Map(m?.states.map((s) => [s.id, s]) ?? []);
    const machine = new Map(m?.machines.map((x) => [x.id, x]) ?? []);
    const current = new Map(d?.current.map((c) => [c.color_id, c]) ?? []);
    const supplyState = new Map(d?.currentSupply.map((c) => [c.supply_id, c]) ?? []);
    const supply = new Map(m?.supplies.map((x) => [x.id, x]) ?? []);
    const feeder = new Map(m?.feeders.map((x) => [x.id, x]) ?? []);
    const reason = new Map(m?.reasons.map((x) => [x.id, x]) ?? []);
    const mechanism = new Map(m?.iso14224.mechanisms.map((x) => [x.code, x]) ?? []);
    return {
      ready: !!m && !!d,
      color,
      state,
      machine,
      current,
      supply,
      feeder,
      supplyState,
      reason,
      mechanism,
      stateOfSupply: (supplyId: number) => state.get(supplyState.get(supplyId)?.state_id ?? -1),
      stateOfColor: (colorId: number) => state.get(current.get(colorId)?.state_id ?? -1),
      classOfColor: (colorId: number): TimeClass | undefined => current.get(colorId)?.time_class,
    };
  });
}

// How a rule reads in a sentence: "Idle counts as a loss".
export const CLASS_PHRASE: Record<TimeClass, string> = {
  running: "counts as run time",
  unplanned_stop: "counts as a loss",
  planned_stop: "is outside planned time",
};

export const CLASS_LABEL: Record<TimeClass, string> = {
  running: "Run time",
  unplanned_stop: "Counts as a loss",
  planned_stop: "Outside planned time",
};

const pctFmt = new Intl.NumberFormat("en-SG", { style: "percent", maximumFractionDigits: 1, minimumFractionDigits: 1 });
export const pct = (v: number | null | undefined) => (v === null || v === undefined || Number.isNaN(v) ? "n/a" : pctFmt.format(v));
export const num = (v: number) => new Intl.NumberFormat("en-SG").format(Math.round(v));

export function dur(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
export const hours = (seconds: number) => `${(seconds / 3600).toLocaleString("en-SG", { maximumFractionDigits: seconds < 36000 ? 1 : 0 })} h`;

const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, ...o });
const fTime = f({ hour: "2-digit", minute: "2-digit", hour12: false });
const fDay = f({ weekday: "short", day: "numeric", month: "short" });
const fDate = f({ day: "numeric", month: "short", year: "numeric" });
export const time = (d: string | number | Date) => fTime.format(new Date(d));
export const day = (d: string | number | Date) => fDay.format(new Date(d));
export const date = (d: string | number | Date) => fDate.format(new Date(d));
export const dateTime = (d: string | number | Date) => `${fDay.format(new Date(d))}, ${fTime.format(new Date(d))}`;
// With the year when it is not this year.
export const when = (d: string | number | Date) => (new Date(d).getFullYear() === new Date().getFullYear() ? dateTime(d) : `${date(d)}, ${fTime.format(new Date(d))}`);

export const SHIFT_NAME = ["", "Morning", "Afternoon", "Night"];
// Shift number in the plant's calendar: the production day starts at plant.dayStartH local time.
export function shiftOf(d: string | number | Date) {
  const h = Number(f({ hour: "2-digit", hour12: false }).format(new Date(d))) % 24;
  return Math.floor(((h - plant.dayStartH + 24) % 24) / plant.shiftHours) + 1;
}

export function bucketLabel(grain: string, b: string) {
  if (grain === "hour") return `${day(b)} ${time(b)}`;
  if (grain === "shift") return `${day(new Date(b))}, ${SHIFT_NAME[shiftOf(b)]}`;
  if (grain === "day") return day(b);
  return `Week of ${day(b)}`;
}

export const sinceMs = (s: LiveState, now: number) => now - Date.parse(s.ts);
