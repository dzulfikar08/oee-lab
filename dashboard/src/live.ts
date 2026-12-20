// The live connection. The server pushes; nothing here polls.
//   snapshot / state  -> written straight into the ['live'] query cache
//   rollup            -> report queries are marked stale and refetch if on screen
//   definitions       -> definitions and every report refetch
import { createSignal } from "solid-js";
import { API } from "./site";
import type { QueryClient } from "@tanstack/solid-query";
import type { LiveState, LivePower, LiveReason, LiveCount, Counts } from "./api";

export type LiveMap = Record<number, LiveState>;
export type PowerMap = Record<number, LivePower>; // last EMS report per feeder
export type ReasonMap = Record<number, LiveReason>; // newest reason per machine

const [status, setStatus] = createSignal<"connecting" | "live" | "down">("connecting");
const [latency, setLatency] = createSignal<{ p50: number; p95: number; n: number } | null>(null);
export { status, latency };

// Machine timestamp -> this browser received it. Same host clock in the lab, so the difference is real.
const samples: number[] = [];
declare global {
  interface Window {
    __oeeLatency: number[];
  }
}
window.__oeeLatency = samples;

function record(ms: number) {
  samples.push(ms);
  if (samples.length > 500) samples.shift();
  const s = [...samples].sort((a, b) => a - b);
  setLatency({ p50: s[Math.floor(s.length / 2)], p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))], n: s.length });
}

export function connectLive(qc: QueryClient) {
  let es: EventSource | null = null;
  let lastRollupInvalidate = 0;

  const open = () => {
    es = new EventSource(`${API}/stream`);
    es.onopen = () => setStatus("live");
    es.onerror = () => setStatus(es?.readyState === EventSource.CLOSED ? "down" : "connecting");
    es.addEventListener("snapshot", (e) => {
      const list = JSON.parse((e as MessageEvent).data) as LiveState[];
      const map: LiveMap = {};
      for (const s of list) map[s.machine_id] = s;
      qc.setQueryData(["live"], map);
      setStatus("live");
    });
    es.addEventListener("state", (e) => {
      const s = JSON.parse((e as MessageEvent).data) as LiveState;
      record(Date.now() - Date.parse(s.ts));
      qc.setQueryData<LiveMap>(["live"], (old) => ({ ...(old ?? {}), [s.machine_id]: s }));
    });
    es.addEventListener("power-snapshot", (e) => {
      const list = JSON.parse((e as MessageEvent).data) as LivePower[];
      const map: PowerMap = {};
      for (const p of list) map[p.feeder_id] = p;
      qc.setQueryData(["power"], map);
    });
    // Every EMS report, heartbeats included: they are how the screen knows the EMS is alive.
    es.addEventListener("power", (e) => {
      const p = JSON.parse((e as MessageEvent).data) as LivePower;
      qc.setQueryData<PowerMap>(["power"], (old) => ({ ...(old ?? {}), [p.feeder_id]: p }));
    });
    es.addEventListener("reason-snapshot", (e) => {
      const map: ReasonMap = {};
      for (const r of JSON.parse((e as MessageEvent).data) as LiveReason[]) map[r.machine_id] = r;
      qc.setQueryData(["reasons"], map);
    });
    es.addEventListener("reason", (e) => {
      const r = JSON.parse((e as MessageEvent).data) as LiveReason;
      qc.setQueryData<ReasonMap>(["reasons"], (old) => ({ ...(old ?? {}), [r.machine_id]: r }));
    });
    // Count board: the shift's totals, then changed totals once a second.
    es.addEventListener("counts-snapshot", (e) => qc.setQueryData(["counts"], JSON.parse((e as MessageEvent).data) as Counts));
    es.addEventListener("counts", (e) => {
      const changed = JSON.parse((e as MessageEvent).data) as LiveCount[];
      qc.setQueryData<Counts>(["counts"], (old) => {
        if (!old) return old;
        const items = new Map(old.items.map((c) => [c.machine_id, c]));
        for (const c of changed) if (c.shift_start === old.shift_start) items.set(c.machine_id, c);
        return { ...old, items: [...items.values()] };
      });
    });
    es.addEventListener("rollup", () => {
      // Rollups land every few seconds under load; reports at most every 15 s is plenty.
      const now = Date.now();
      if (now - lastRollupInvalidate < 15_000) return;
      lastRollupInvalidate = now;
      // Not awaited: the refetches run in the background and a failed one shows as that query's error.
      void qc.invalidateQueries({ queryKey: ["report"] });
      void qc.invalidateQueries({ queryKey: ["losses"] });
      void qc.invalidateQueries({ queryKey: ["timeline"] });
    });
    // Someone saved a new floor layout: every map redraws.
    es.addEventListener("layout", () => qc.invalidateQueries({ queryKey: ["layout"] }));
    es.addEventListener("definitions", () => {
      // Background refetches, as for "rollup".
      void qc.invalidateQueries({ queryKey: ["definitions"] });
      void qc.invalidateQueries({ queryKey: ["report"] });
      void qc.invalidateQueries({ queryKey: ["losses"] });
      void qc.invalidateQueries({ queryKey: ["timeline"] });
    });
  };
  open();
  return () => es?.close();
}
