// Horizontal bars, sorted by the caller. Values are printed at the bar end, so no hover is needed to read them.
import { For, type JSX } from "solid-js";

export type Bar = { key: string | number; label: JSX.Element; value: number; text: string; note?: string; muted?: boolean };

export function Bars(props: { bars: Bar[]; title: string; caption?: string }) {
  const max = () => Math.max(1, ...props.bars.map((b) => b.value));
  return (
    <figure class="chart bars" aria-label={props.title}>
      <figcaption class="chart-title">{props.title}</figcaption>
      <For each={props.bars}>
        {(b) => (
          <div class="bar-row" classList={{ muted: b.muted }}>
            <div class="bar-label">{b.label}</div>
            <div class="bar-track">
              <div class="bar-fill" style={{ width: `${(b.value / max()) * 100}%` }} />
            </div>
            <div class="bar-value">{b.text}</div>
            <div class="bar-note">{b.note ?? ""}</div>
          </div>
        )}
      </For>
      {props.caption && <p class="chart-caption">{props.caption}</p>}
    </figure>
  );
}
