// Live floor plan: every machine where it stands, coloured by its lamp. Breakdowns are listed
// beside the map; picking one draws the walking route from a start point along the walkways.
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { createQuery } from "@tanstack/solid-query";
import { api } from "../api";
import { useLabels, useLive, useMeta, useMachinePower, useReasons, dur } from "../lib";
import { Zones, Walkways, Pois, pts } from "../layout/Plan";
import { box, center, type Pt } from "../layout/types";
import { buildGraph, route, walkTime } from "../layout/route";
import { Select } from "../ui/Select";
import { Lamp } from "../Lamp";
import { Status, areaName } from "../ui/Status";

export const useLayout = () => createQuery(() => ({ queryKey: ["layout"], queryFn: api.layout, staleTime: Infinity }));

export default function FloorMap() {
  const layout = useLayout();
  const live = useLive();
  const labels = useLabels();
  const mpower = useMachinePower();
  const reasons = useReasons();
  // The reason given for a machine's current stop (a few seconds of clock skew allowed, as in the reports).
  const reasonFor = (machineId: number, stopTs: string) => {
    const r = reasons.data?.[machineId];
    if (!r) return undefined;
    const d = Date.parse(r.stop_ts) - Date.parse(stopTs);
    return d >= -1000 && d <= 5000 ? labels().reason.get(r.reason_id) : undefined;
  };
  const meta = useMeta();
  const [now, setNow] = createSignal(Date.now());
  const t = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(t));

  const doc = () => layout.data?.doc;
  const graph = createMemo(() => (doc() ? buildGraph(doc()!.walkways) : null));
  const [startId, setStartId] = createSignal<string | null>(null);
  const start = () => doc()?.pois.find((p) => p.id === (startId() ?? doc()?.pois[0]?.id));
  const [picked, setPicked] = createSignal<number | null>(null);

  const placed = createMemo(() => new Map(doc()?.machines.map((m) => [m.machine_id, m]) ?? []));
  const colorOf = (id: number) => {
    const s = live.data?.[id];
    return s ? labels().color.get(s.color_id) : undefined;
  };

  // Red lamps, longest first, with the walk from the chosen start point.
  const breakdowns = createMemo(() => {
    const g = graph();
    const st = start();
    return (
      Object.values(live.data ?? {})
        // A red lamp on a machine the EMS says has no power is not a breakdown: the lamp is stale.
        .filter((s) => labels().color.get(s.color_id)?.code === "RED" && mpower().get(s.machine_id)?.kind !== "off")
        .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
        .map((s) => {
          const pm = placed().get(s.machine_id);
          const r = pm && g && st ? route(g, [st.x, st.y], center(pm)) : null;
          return { s, m: labels().machine.get(s.machine_id), pm, r };
        })
    );
  });
  // Follow the pick while it is red; otherwise show the longest-running breakdown.
  const current = createMemo(() => breakdowns().find((b) => b.s.machine_id === picked()) ?? breakdowns()[0]);
  const withoutPower = createMemo(() => [...mpower().entries()].filter(([, p]) => p.kind === "off"));
  const unplaced = () => (meta.data?.machines.length ?? 0) - (doc()?.machines.length ?? 0);

  return (
    <Show when={doc() && labels().ready} fallback={<Status q={[layout, live]} what="the floor plan" />}>
      <div class="map-layout">
        <div class="map-wrap">
          <svg class="plan" viewBox={`-1 -1 ${doc()!.width + 2} ${doc()!.height + 2}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label="Floor plan with machine states">
            <rect class="building" x={0} y={0} width={doc()!.width} height={doc()!.height} />
            <Zones doc={doc()!} />
            <Walkways doc={doc()!} />
            <Show when={current()?.r}>{(r) => <polyline class="route" points={pts(r().points as Pt[])} />}</Show>
            <For each={doc()!.machines}>
              {(pm) => {
                const b = box(pm);
                const c = () => colorOf(pm.machine_id);
                const code = () => labels().machine.get(pm.machine_id)?.code ?? "";
                const pw = () => mpower().get(pm.machine_id);
                const noPower = () => pw()?.kind === "off";
                const isRed = () => !noPower() && c()?.code === "RED";
                return (
                  <g
                    class="mach"
                    data-code={code()}
                    data-color={c()?.code}
                    data-seq={live.data?.[pm.machine_id]?.seq}
                    classList={{ red: isRed(), nopower: noPower(), running: !noPower() && c()?.code === "GREEN", target: current()?.s.machine_id === pm.machine_id }}
                    onClick={() => isRed() && setPicked(pm.machine_id)}
                  >
                    <title>
                      {noPower() ? `${code()}: no power (EMS: ${labels().supply.get((pw() as any).supplyId)?.name})` : `${code()}: ${c() ? labels().stateOfColor(c()!.id)?.name : "no data"}`}
                    </title>
                    <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={0.3} style={{ stroke: isRed() || noPower() ? undefined : (c()?.hex ?? "#3a434a") }} />
                    <text x={b.x + b.w / 2} y={b.y + b.h / 2 + 0.45} font-size={String(Math.min(1.2, b.w / 3.6))}>
                      {code().replace("-", "")}
                    </text>
                  </g>
                );
              }}
            </For>
            <Pois doc={doc()!} />
            <Show when={start()}>{(p) => <circle class="start" cx={p().x} cy={p().y} r={1.6} />}</Show>
          </svg>
        </div>

        <aside class="attention" aria-label="Breakdowns now">
          <h2>
            Breakdowns now <span class="count">{breakdowns().length}</span>
          </h2>
          <Show when={(doc()?.pois.length ?? 0) > 0}>
            <Select label="Walk from" value={start()?.id ?? ""} onChange={setStartId} options={doc()!.pois.map((p) => ({ value: p.id, label: p.label }))} />
          </Show>
          <Show when={breakdowns().length} fallback={<p class="empty">No red lamps right now.</p>}>
            <ol class="att-list">
              <For each={breakdowns()}>
                {(b) => (
                  <li>
                    <button
                      type="button"
                      class="att"
                      classList={{ on: current()?.s.machine_id === b.s.machine_id }}
                      onClick={() => setPicked(b.s.machine_id)}
                      aria-pressed={current()?.s.machine_id === b.s.machine_id}
                    >
                      <Lamp code="RED" hex={labels().color.get(b.s.color_id)?.hex} size="s" />
                      <span class="att-code">{b.m?.code}</span>
                      <span class="att-time">{dur((now() - Date.parse(b.s.ts)) / 1000)}</span>
                      <span class="att-where">{b.m ? `${areaName(b.m.area)} line ${b.m.line.split("-l")[1]}` : ""}</span>
                      <span class="att-reason" classList={{ none: !reasonFor(b.s.machine_id, b.s.ts) }}>
                        {reasonFor(b.s.machine_id, b.s.ts)?.name ?? "No reason given yet"}
                      </span>
                      <span class="att-walk">{!b.pm ? "not on the map" : b.r ? `${Math.round(b.r.length)} m, ${walkTime(b.r.length)}` : "no walkway leads there"}</span>
                    </button>
                  </li>
                )}
              </For>
            </ol>
          </Show>
          <Show when={withoutPower().length}>
            <h2 class="att-sub">
              Without power <span class="count">{withoutPower().length}</span>
            </h2>
            <p class="hint">Per the EMS. Not counted as breakdowns: the lamps on these machines are dark.</p>
          </Show>
          <Show when={unplaced() > 0}>
            <p class="hint">
              {unplaced()} machines are not on the map yet. <a href="#/layout">Place them in the layout editor</a>.
            </p>
          </Show>
          <p class="hint">
            Layout revision {layout.data!.revision}
            {layout.data!.revision === 0 ? " (generated, not saved yet)" : ""}. <a href="#/layout">Edit the layout</a>
          </p>
        </aside>
      </div>
    </Show>
  );
}
