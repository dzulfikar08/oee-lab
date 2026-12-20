// Machine timeline: one row per machine, one block per lamp state, in the lamp's colour.
import { createSignal, For, Show } from "solid-js";
import { useWidth } from "./size";
import type { Timeline } from "../api";
import { time, dur } from "../lib";

type Labels = { color: Map<number, { hex: string; code: string }>; state: Map<number, { name: string }>; machine: Map<number, { code: string }>; reason?: Map<number, { name: string }> };

export function Gantt(props: { data: Timeline; labels: Labels; title: string }) {
  let box: HTMLDivElement | undefined;
  const width = useWidth(() => box, 900);
  const ROW = 22,
    GAP = 4,
    LEFT = 74,
    TOP = 22;
  const from = () => Date.parse(props.data.from);
  const to = () => Date.parse(props.data.to);
  const x = (t: number) => LEFT + ((Math.min(to(), Math.max(from(), t)) - from()) / (to() - from())) * (width() - LEFT - 8);
  const rowOf = (id: number) => props.data.machines.indexOf(id);
  const height = () => TOP + props.data.machines.length * (ROW + GAP) + 4;
  const [hover, setHover] = createSignal<{ i: number; px: number; py: number } | null>(null);
  const ticks = () => {
    const span = to() - from();
    const step = span > 2 * 864e5 ? 6 * 36e5 : span > 864e5 / 2 ? 2 * 36e5 : 36e5;
    const out: number[] = [];
    for (let t = Math.ceil(from() / step) * step; t <= to(); t += step) out.push(t);
    return out;
  };

  return (
    <figure class="chart" aria-label={props.title}>
      <figcaption class="chart-title">{props.title}</figcaption>
      <div class="chart-box" ref={box} style={{ height: `${height()}px` }}>
        <svg width={width()} height={height()} role="img" aria-label={props.title} onPointerLeave={() => setHover(null)}>
          <defs>
            {/* Hatching marks time the EMS says had no power: the lamp colour there is not real. */}
            <pattern id="nopower" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="6" height="6" fill="#0b0d0e" />
              <line x1="0" y1="0" x2="0" y2="6" stroke="#e5484d" stroke-width="2" />
            </pattern>
          </defs>
          <For each={ticks()}>
            {(t) => (
              <g>
                <line class="grid" x1={x(t)} x2={x(t)} y1={TOP - 4} y2={height()} />
                <text class="axis" x={x(t)} y={12} text-anchor="middle">
                  {time(t)}
                </text>
              </g>
            )}
          </For>
          <For each={props.data.machines}>
            {(id, i) => (
              <text class="axis row-label" x={0} y={TOP + i() * (ROW + GAP) + ROW / 2 + 4}>
                {props.labels.machine.get(id)?.code}
              </text>
            )}
          </For>
          <For each={props.data.rows}>
            {(r, i) => {
              const x0 = () => x(Date.parse(r.s));
              const w = () => Math.max(1, x(Date.parse(r.e)) - x0());
              return (
                <rect
                  x={x0()}
                  y={TOP + rowOf(r.machine_id) * (ROW + GAP)}
                  width={w()}
                  height={ROW}
                  fill={r.supply_id >= 3 ? "url(#nopower)" : props.labels.color.get(r.color_id)?.hex}
                  opacity={r.supply_id === 2 ? 0.45 : 1}
                  class="block"
                  onPointerEnter={(e) => setHover({ i: i(), px: e.offsetX, py: e.offsetY })}
                />
              );
            }}
          </For>
        </svg>
        <Show when={hover() && props.data.rows[hover()!.i]}>
          {(r) => (
            <div class="tooltip" style={{ left: `${Math.min(width() - 200, Math.max(0, hover()!.px - 100))}px`, top: `${hover()!.py + 14}px` }}>
              <div class="tooltip-label">
                {props.labels.machine.get(r().machine_id)?.code}, {r().supply_id >= 3 ? "no power (EMS)" : `${props.labels.color.get(r().color_id)?.code.toLowerCase()} lamp`}
                {r().supply_id === 2 ? ", no EMS data" : ""}
              </div>
              <div class="tooltip-value">{r().state_id ? props.labels.state.get(r().state_id!)?.name : "No definition"}</div>
              <div class="tooltip-detail">
                {time(r().s)} to {time(r().e)}, {dur((Date.parse(r().e) - Date.parse(r().s)) / 1000)}
              </div>
              <Show when={r().reason_id > 0}>
                <div class="tooltip-detail">Reason: {props.labels.reason?.get(r().reason_id)?.name}</div>
              </Show>
            </div>
          )}
        </Show>
      </div>
    </figure>
  );
}
