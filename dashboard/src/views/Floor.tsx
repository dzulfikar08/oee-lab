// Live floor board. Every lamp change is pushed; the clock only re-renders "time in state".
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { createQuery } from "@tanstack/solid-query";
import { api, type Machine } from "../api";
import { Lamp, Swatch } from "../Lamp";
import { useLabels, useLive, useMeta, useNow, useMachinePower, pct, dur, SHIFT_NAME, time } from "../lib";
import { PowerBanner } from "../ui/PowerBanner";
import { Status, areaName } from "../ui/Status";
import FloorMap from "./FloorMap";

// Map or line cards; remembered per screen.
const [mode, setMode] = createSignal<"map" | "lines">((localStorage.getItem("floor-mode") as "map" | "lines") ?? "map");
const pickMode = (m: "map" | "lines") => {
  setMode(m);
  localStorage.setItem("floor-mode", m);
};

export default function Floor() {
  const meta = useMeta();
  const live = useLive();
  const labels = useLabels();
  const mpower = useMachinePower();
  const cal = useNow();
  const [now, setNow] = createSignal(Date.now());
  const tick = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(tick));

  // Current shift, per machine and for the plant. Refetched when the server says the rollup moved.
  const shiftQ = (by: "plant" | "machine") =>
    createQuery(() => ({
      queryKey: ["report", "floor", by, cal.data?.shift_start],
      enabled: !!cal.data,
      queryFn: () => api.report({ grain: "shift", from: cal.data!.shift_start, to: new Date(Date.parse(cal.data!.shift_start) + 8 * 36e5).toISOString(), by }),
    }));
  const plant = shiftQ("plant");
  const perMachine = shiftQ("machine");
  const oeeByMachine = createMemo(() => new Map(perMachine.data?.rows.map((r) => [r.machine_id!, r.oee]) ?? []));

  const lines = createMemo(() => {
    const g = new Map<string, { area: string; line: string; machines: Machine[] }>();
    for (const m of meta.data?.machines ?? []) {
      const k = `${m.area}/${m.line}`;
      if (!g.has(k)) g.set(k, { area: m.area, line: m.line, machines: [] });
      g.get(k)!.machines.push(m);
    }
    return [...g.values()];
  });

  // How many machines are in each state right now, by the definitions valid now.
  const census = createMemo(() => {
    const l = labels();
    const counts = new Map<number, number>();
    let dark = 0;
    for (const s of Object.values(live.data ?? {})) {
      if (mpower().get(s.machine_id)?.kind === "off") {
        dark++;
        continue;
      }
      counts.set(s.color_id, (counts.get(s.color_id) ?? 0) + 1);
    }
    const rows = (meta.data?.colors ?? []).map((c) => ({ c: { hex: c.hex, code: c.code }, name: l.stateOfColor(c.id)?.name ?? c.code, n: counts.get(c.id) ?? 0 }));
    return dark ? [...rows, { c: { hex: "#0b0d0e", code: "NOPOWER" }, name: "No power (EMS)", n: dark }] : rows;
  });

  const p = () => plant.data?.rows[0];

  return (
    <Show when={meta.data && labels().ready} fallback={<Status q={[meta, live]} what="the floor" />}>
      <section class="floor">
        <header class="floor-head">
          <div class="shift-kpi">
            <div class="kpi-caption">
              {SHIFT_NAME[cal.data?.shift_no ?? 0]} shift since {cal.data ? time(cal.data.shift_start) : ""}, plant OEE
            </div>
            <div class="kpi-hero">{pct(p()?.oee)}</div>
            <dl class="apq">
              <div>
                <dt>Availability</dt>
                <dd>{pct(p()?.availability)}</dd>
              </div>
              <div>
                <dt>Performance</dt>
                <dd>{pct(p()?.performance)}</dd>
              </div>
              <div>
                <dt>Quality</dt>
                <dd>{pct(p()?.quality)}</dd>
              </div>
            </dl>
          </div>
          <ul class="census" aria-label="Machines per state right now">
            <For each={census()}>
              {(x) => (
                <li>
                  <Swatch hex={x.c.hex} code={x.c.code} />
                  <span class="census-n">{x.n}</span>
                  <span class="census-label">{x.name}</span>
                </li>
              )}
            </For>
          </ul>
        </header>

        <Show when={Object.keys(live.data ?? {}).length === 0}>
          <p class="empty">No machine has reported yet. Start the machine app (docker compose up machines) and lamps appear here as they change.</p>
        </Show>

        <PowerBanner />
        <div class="view-switch">
          <div class="seg-control" role="radiogroup" aria-label="Floor view">
            <button type="button" role="radio" aria-checked={mode() === "map"} classList={{ on: mode() === "map" }} onClick={() => pickMode("map")}>
              Map
            </button>
            <button type="button" role="radio" aria-checked={mode() === "lines"} classList={{ on: mode() === "lines" }} onClick={() => pickMode("lines")}>
              Lines
            </button>
          </div>
        </div>

        <Show when={mode() === "map"}>
          <FloorMap />
        </Show>
        <Show when={mode() === "lines"}>
          <div class="lines">
            <For each={lines()}>
              {(ln) => (
                <div class="line-row">
                  <a class="line-name" href={`#/losses?line=${ln.machines[0].line_id}`} title="Open this line's timeline">
                    <span class="line-area">{areaName(ln.area)}</span>
                    <span>Line {ln.line.split("-l")[1]}</span>
                  </a>
                  <div class="tiles">
                    <For each={ln.machines}>
                      {(m) => {
                        const s = () => live.data?.[m.id];
                        const c = () => (s() ? labels().color.get(s()!.color_id) : undefined);
                        const pw = () => mpower().get(m.id);
                        const st = () => (pw()?.kind === "off" ? labels().stateOfSupply((pw() as any).supplyId) : s() ? labels().stateOfColor(s()!.color_id) : undefined);
                        const oee = () => oeeByMachine().get(m.id);
                        return (
                          <div
                            class="tile"
                            data-code={m.code}
                            data-color={c()?.code}
                            data-seq={s()?.seq}
                            classList={{ alert: pw()?.kind !== "off" && c()?.code === "RED", stale: !s(), nopower: pw()?.kind === "off" }}
                            title={`${m.name}: ${st()?.name ?? "no data"}`}
                          >
                            <Lamp code={pw()?.kind === "off" ? undefined : c()?.code} hex={c()?.hex} />
                            <div class="tile-body">
                              <div class="tile-code">{m.code}</div>
                              <div class="tile-state">{st()?.name ?? "No data"}</div>
                              <div class="tile-meta">
                                <span>{s() ? dur((now() - Date.parse(s()!.ts)) / 1000) : ""}</span>
                                <span class="tile-oee">{oee() === undefined ? "" : pct(oee())}</span>
                              </div>
                            </div>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>
      </section>
    </Show>
  );
}
