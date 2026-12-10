import { createQuery } from "@tanstack/solid-query";
import { createMemo } from "solid-js";
import { api, type LiveState, type TimeClass } from "./api";
import type { LiveMap } from "./live";

export const TZ = "Asia/Singapore";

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
    return {
      ready: !!m && !!d,
      color, state, machine, current,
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
export const when = (d: string | number | Date) =>
  new Date(d).getFullYear() === new Date().getFullYear() ? dateTime(d) : `${date(d)}, ${fTime.format(new Date(d))}`;

export const SHIFT_NAME = ["", "Morning", "Afternoon", "Night"];
export function shiftOf(d: string | number | Date) {
  const h = Number(f({ hour: "2-digit", hour12: false }).format(new Date(d)));
  return Math.floor(((h + 18) % 24) / 8) + 1;
}

export function bucketLabel(grain: string, b: string) {
  if (grain === "hour") return `${day(b)} ${time(b)}`;
  if (grain === "shift") return `${day(new Date(b))}, ${SHIFT_NAME[shiftOf(b)]}`;
  if (grain === "day") return day(b);
  return `Week of ${day(b)}`;
}

export const sinceMs = (s: LiveState, now: number) => now - Date.parse(s.ts);
