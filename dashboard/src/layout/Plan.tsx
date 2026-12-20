// The parts of the floor plan both the live map and the designer draw.
import { For } from "solid-js";
import type { LayoutDoc, Pt } from "./types";

export const pts = (p: Pt[]) => p.map(([x, y]) => `${x},${y}`).join(" ");

export function Zones(props: { doc: LayoutDoc; selected?: string | null; onPick?: (id: string, e: PointerEvent) => void }) {
  return (
    <For each={props.doc.zones}>
      {(z) => (
        <g class="zone" classList={{ sel: props.selected === z.id }} onPointerDown={(e) => props.onPick?.(z.id, e)}>
          <rect x={z.x} y={z.y} width={z.w} height={z.h} />
          <text x={z.x + 1} y={z.y + 1.9}>
            {z.label}
          </text>
        </g>
      )}
    </For>
  );
}

export function Walkways(props: { doc: LayoutDoc; selected?: string | null; onPick?: (id: string, e: PointerEvent) => void }) {
  return (
    <For each={props.doc.walkways}>
      {(w) => <polyline class="walkway" classList={{ sel: props.selected === w.id }} points={pts(w.points)} stroke-width={w.width} onPointerDown={(e) => props.onPick?.(w.id, e)} />}
    </For>
  );
}

export function Pois(props: { doc: LayoutDoc; selected?: string | null; onPick?: (id: string, e: PointerEvent) => void }) {
  return (
    <For each={props.doc.pois}>
      {(p) => (
        <g class="poi" classList={{ sel: props.selected === p.id }} onPointerDown={(e) => props.onPick?.(p.id, e)}>
          <circle cx={p.x} cy={p.y} r={1.1} />
          <text x={p.x + 1.6} y={p.y - 1.2}>
            {p.label}
          </text>
        </g>
      )}
    </For>
  );
}
