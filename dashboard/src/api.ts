import { API } from "./site";
// Typed access to the reporting API. Server state lives in TanStack Query.
export type Machine = { id: number; code: string; name: string; line_id: number; line: string; area: string; feeder_id: number | null };
export type Feeder = { id: number; code: string; name: string; parent_id: number | null };
export type Supply = { id: number; code: string; name: string; energized: boolean | null };
export type LivePower = { feeder_id: number; feeder: string; supply_id: number; ts: string; seq: number };
export type Color = { id: number; code: string; hex: string };
export type State = { id: number; code: string; name: string };
export type Meta = {
  plant: { code: string; timezone: string; day_start: string; shift_hours: number; ems_stale_after_s: number };
  machines: Machine[];
  colors: Color[];
  states: State[];
  products: { id: number; code: string; name: string }[];
  feeders: Feeder[];
  supplies: Supply[];
  reasons: Reason[];
  iso14224: { modes: Code[]; mechanisms: Code[]; causes: Code[] };
};
export type Code = { code: string; name: string };
export type Reason = { id: number; code: string; name: string; iso22400_element: string; is_failure: boolean; default_mode: string | null; default_mechanism: string | null };
export type LiveReason = { machine_id: number; stop_ts: string; reason_id: number };
// Current shift totals per machine (ISO 22400: good GQ, scrap SQ, rework RQ)
export type LiveCount = { machine_id: number; shift_start: string; good: number; reject: number; rework: number };
export type Counts = { shift_start: string; shift_end: string; items: LiveCount[] };
export type CountBoard = {
  shift_start: string;
  shift_end: string;
  shift_no: number;
  production_date: string;
  target_oee: number;
  machines: { machine_id: number; run_s: number; planned_s: number; ideal_cycle_s: number }[];
};
export type LiveState = {
  machine_id: number;
  machine: string;
  color_id: number;
  product_id: number | null;
  ts: string;
  seq: number;
  seen_at: string;
};
export type TimeClass = "running" | "unplanned_stop" | "planned_stop";
export type ReportRow = {
  bucket: string;
  machine_id: number | null;
  run_s: number;
  unplanned_s: number;
  planned_stop_s: number;
  ideal_s: number;
  good: number;
  reject: number;
  rework: number;
  availability: number | null;
  performance: number | null;
  quality: number | null;
  oee: number | null;
};
export type Report = { grain: Grain; from: string; to: string; by: string; version: number; source?: "postgres" | "clickhouse"; ms: number; rows: ReportRow[] };
export type Grain = "hour" | "shift" | "day" | "week" | "all";
export type Losses = {
  byState: { state_id: number; time_class: TimeClass; seconds: number; entries: number }[];
  byMachine: { machine_id: number; seconds: number }[];
  bySupply: { supply_id: number; seconds: number }[];
  byReason: { reason_id: number; time_class: TimeClass; seconds: number; entries: number }[];
  byMechanism: { mechanism: string | null; events: number; seconds: number }[];
};
export type Timeline = {
  from: string;
  to: string;
  machines: number[];
  rows: { machine_id: number; s: string; e: string; color_id: number; supply_id: number; reason_id: number; state_id: number | null; time_class: TimeClass | null }[];
};
export type DefinitionRow = { version: number; valid_from: string; recorded_at: string; recorded_by: string; reason: string };
export type Definitions = {
  version: number;
  colorMap: (DefinitionRow & { color_id: number; state_id: number })[];
  stateRules: (DefinitionRow & { state_id: number; time_class: TimeClass })[];
  current: { color_id: number; state_id: number; time_class: TimeClass }[];
  supplyMap: (DefinitionRow & { supply_id: number; state_id: number })[];
  currentSupply: { supply_id: number; state_id: number; time_class: TimeClass }[];
};
export type CalendarNow = { hour: string; production_date: string; shift_no: number; shift_start: string; day_start: string; week_start: string; now: string };

import type { LayoutRow, LayoutDoc } from "./layout/types";

export class ApiError extends Error {}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError("The reporting service is not reachable.");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error ?? `Request failed (${res.status})`);
  return body as T;
}

const qs = (p: Record<string, string | number | null | undefined>) =>
  new URLSearchParams(
    Object.entries(p)
      .filter(([, v]) => v !== null && v !== undefined && v !== "")
      .map(([k, v]) => [k, String(v)]),
  ).toString();

export const api = {
  meta: () => req<Meta>(`${API}/meta`),
  now: () => req<CalendarNow>(`${API}/calendar/now`),
  live: () => req<{ states: LiveState[]; power: LivePower[]; reasons: LiveReason[]; counts: Counts }>(`${API}/live`),
  countboard: () => req<CountBoard>(`${API}/countboard`),
  report: (p: { grain: Grain; from: string; to: string; by?: "plant" | "machine"; machine?: number | null; version?: number | null }) => req<Report>(`${API}/report?${qs(p)}`),
  losses: (p: { from: string; to: string; machine?: number | null; version?: number | null }) => req<Losses>(`${API}/losses?${qs(p)}`),
  timeline: (p: { from: string; to: string; line: number; version?: number | null }) => req<Timeline>(`${API}/timeline?${qs(p)}`),
  definitions: () => req<Definitions>(`${API}/definitions`),
  layout: () => req<LayoutRow>(`${API}/layout`),
  saveLayout: (b: { doc: LayoutDoc; note: string; base: number }) =>
    req<{ revision: number }>(`${API}/layout`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }),
  addColorMap: (b: { color_id: number; state_id: number; valid_from: string; reason: string; recorded_by?: string }) =>
    req(`${API}/definitions/color-map`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }),
  addSupplyMap: (b: { supply_id: number; state_id: number; valid_from: string; reason: string; recorded_by?: string }) =>
    req(`${API}/definitions/supply-map`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }),
  addStateRule: (b: { state_id: number; time_class: TimeClass; valid_from: string; reason: string; recorded_by?: string }) =>
    req(`${API}/definitions/state-rule`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }),
};
