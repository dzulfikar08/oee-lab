// One series over evenly spaced periods, 0-100 %. Crosshair and tooltip on hover.
import { createMemo, createSignal, For, Show } from "solid-js";
import { useWidth } from "./size";

export type Point = { label: string; value: number | null; detail?: string };

export function LineChart(props: { points: Point[]; height?: number; title: string; format: (v: number | null) => string; compact?: boolean }) {
  let box: HTMLDivElement | undefined;
  const width = useWidth(() => box);
  const [hover, setHover] = createSignal<number | null>(null);
  const h = () => props.height ?? 220;
  const pad = () => (props.compact ? { l: 34, r: 8, t: 8, b: 20 } : { l: 44, r: 12, t: 12, b: 28 });
  const n = () => props.points.length;
  const x = (i: number) => pad().l + (n() <= 1 ? 0 : (i * (width() - pad().l - pad().r)) / (n() - 1));
  const y = (v: number) => pad().t + (1 - Math.min(1.2, Math.max(0, v))) * (h() - pad().t - pad().b);

  // Break the line where a period has no value instead of drawing through it.
  const path = createMemo(() => {
    let d = "";
    let pen = false;
    props.points.forEach((p, i) => {
      if (p.value === null) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`;
      pen = true;
    });
    return d;
  });
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  // Space labels by their measured length so they never collide.
  const labelEvery = () => {
    const longest = Math.max(4, ...props.points.map((p) => p.label.length));
    const fit = Math.max(2, Math.floor((width() - pad().l - pad().r) / (longest * 6.4 + 16)));
    return Math.max(1, Math.ceil(n() / fit));
  };

  const onMove = (e: PointerEvent) => {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    const px = e.clientX - r.left;
    const i = Math.round(((px - pad().l) / (width() - pad().l - pad().r)) * (n() - 1));
    setHover(i >= 0 && i < n() ? i : null);
  };

  return (
    <figure class="chart" aria-label={props.title}>
      <figcaption class="chart-title">{props.title}</figcaption>
      <div class="chart-box" ref={box} style={{ height: `${h()}px` }}>
        <svg width={width()} height={h()} onPointerMove={onMove} onPointerLeave={() => setHover(null)} role="img" aria-label={props.title}>
          <For each={ticks}>
            {(t) => (
              <g>
                <line class="grid" x1={pad().l} x2={width() - pad().r} y1={y(t)} y2={y(t)} />
                <text class="axis" x={pad().l - 6} y={y(t) + 4} text-anchor="end">
                  {Math.round(t * 100)}%
                </text>
              </g>
            )}
          </For>
          <For each={props.points}>
            {(p, i) => (
              <Show when={i() % labelEvery() === 0 && !props.compact}>
                <text class="axis" x={x(i())} y={h() - 8} text-anchor={x(i()) < pad().l + 60 ? "start" : x(i()) > width() - pad().r - 60 ? "end" : "middle"}>
                  {p.label}
                </text>
              </Show>
            )}
          </For>
          <path class="series" d={path()} />
          <Show when={hover() !== null && props.points[hover()!]}>
            {(p) => (
              <g>
                <line class="crosshair" x1={x(hover()!)} x2={x(hover()!)} y1={pad().t} y2={h() - pad().b} />
                <Show when={p().value !== null}>
                  <circle class="marker" cx={x(hover()!)} cy={y(p().value!)} r="4" />
                </Show>
              </g>
            )}
          </Show>
        </svg>
        <Show when={hover() !== null && props.points[hover()!]}>
          {(p) => (
            <div class="tooltip" style={{ left: `${Math.min(width() - 180, Math.max(0, x(hover()!) - 90))}px` }}>
              <div class="tooltip-label">{p().label}</div>
              <div class="tooltip-value">{props.format(p().value)}</div>
              <Show when={p().detail}>
                <div class="tooltip-detail">{p().detail}</div>
              </Show>
            </div>
          )}
        </Show>
      </div>
    </figure>
  );
}
