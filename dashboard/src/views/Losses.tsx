// Where the time went: downtime Pareto by state, worst machines, and a line timeline.
import { createMemo, createSignal, For, Show } from "solid-js";
import { createQuery } from "@tanstack/solid-query";
import { api } from "../api";
import { Bars } from "../charts/Bars";
import { Gantt } from "../charts/Gantt";
import { Swatch } from "../Lamp";
import { useLabels, useMeta, useNow, useDefinitions, hours, pct, num, dateTime } from "../lib";
import { Status, areaName } from "./Floor";
import { version } from "./Oee";

type Span = "shift" | "day" | "week";
const SPANS: { s: Span; label: string }[] = [
  { s: "shift", label: "This shift" },
  { s: "day", label: "Last 24 hours" },
  { s: "week", label: "Last 7 days" },
];

function initialLine() {
  const m = /line=(\d+)/.exec(location.hash);
  return m ? Number(m[1]) : null;
}

export default function Losses() {
  const meta = useMeta();
  const labels = useLabels();
  const defs = useDefinitions();
  const cal = useNow();
  const [span, setSpan] = createSignal<Span>("day");
  const [line, setLine] = createSignal<number | null>(initialLine());

  const range = createMemo(() => {
    const H = 36e5;
    const to = Math.ceil(Date.now() / H) * H;
    if (span() === "shift" && cal.data) return { from: cal.data.shift_start, to: new Date(Date.parse(cal.data.shift_start) + 8 * H).toISOString() };
    return { from: new Date(to - (span() === "week" ? 7 * 24 : 24) * H).toISOString(), to: new Date(to).toISOString() };
  });
  const lines = createMemo(() => {
    const seen = new Map<number, string>();
    for (const m of meta.data?.machines ?? []) if (!seen.has(m.line_id)) seen.set(m.line_id, `${areaName(m.area)} line ${m.line.split("-l")[1]}`);
    return [...seen];
  });
  const lineId = () => line() ?? lines()[0]?.[0] ?? null;

  const losses = createQuery(() => ({
    queryKey: ["losses", range().from, range().to, version()],
    queryFn: () => api.losses({ ...range(), version: version() }),
    placeholderData: (p) => p,
  }));
  // The timeline reads raw events, so keep it to at most a day.
  const tlRange = createMemo(() => {
    const r = range();
    const to = Math.min(Date.parse(r.to), Date.now());
    return { from: new Date(Math.max(Date.parse(r.from), to - 24 * 36e5)).toISOString(), to: new Date(to).toISOString() };
  });
  const timeline = createQuery(() => ({
    queryKey: ["timeline", lineId(), tlRange().from, version()],
    enabled: lineId() !== null,
    queryFn: () => api.timeline({ ...tlRange(), line: lineId()!, version: version() }),
    placeholderData: (p) => p,
  }));

  const pareto = createMemo(() => {
    const l = labels();
    const rows = (losses.data?.byState ?? []).filter((r) => r.time_class !== "running");
    const lossTotal = rows.filter((r) => r.time_class === "unplanned_stop").reduce((a, r) => a + r.seconds, 0);
    let cum = 0;
    return rows.map((r) => {
      const st = l.state.get(r.state_id);
      const colorId = [...l.current].find(([, v]) => v.state_id === r.state_id)?.[0];
      const c = colorId ? l.color.get(colorId) : undefined;
      const isLoss = r.time_class === "unplanned_stop";
      if (isLoss) cum += r.seconds;
      return {
        key: r.state_id,
        label: <><Swatch hex={c?.hex} code={c?.code} /> {st?.name}</>,
        value: r.seconds,
        text: hours(r.seconds),
        note: isLoss ? `${num(r.entries)} stops, ${pct(cum / lossTotal)} cumulative` : "planned, not a loss",
        muted: !isLoss,
      };
    });
  });
  const worst = createMemo(() =>
    (losses.data?.byMachine ?? []).map((r) => ({
      key: r.machine_id,
      label: <>{labels().machine.get(r.machine_id)?.code}</>,
      value: r.seconds,
      text: hours(r.seconds),
    })),
  );

  return (
    <section class="report">
      <div class="filters" role="group" aria-label="Loss filters">
        <div class="seg-control" role="radiogroup" aria-label="Range">
          <For each={SPANS}>
            {(x) => (
              <button type="button" role="radio" aria-checked={span() === x.s} classList={{ on: span() === x.s }} onClick={() => setSpan(x.s)}>{x.label}</button>
            )}
          </For>
        </div>
        <span class="filters-note">
          {dateTime(range().from)} to {dateTime(range().to)}, definitions {version() ? `as of version ${version()}` : `version ${defs.data?.version ?? ""}`}
        </span>
      </div>

      <Show when={losses.data} fallback={<Status q={[losses]} what="losses" />}>
        <div class="two-col">
          <Show when={pareto().length} fallback={<p class="empty">No stops recorded in this range.</p>}>
            <Bars title="Lost time by state, whole plant" bars={pareto()}
                  caption="Sorted by hours. Grey rows are planned stops: they do not count against OEE under the current definitions." />
          </Show>
          <Show when={worst().length} fallback={<p class="empty">No machine lost time in this range.</p>}>
            <Bars title="Machines with the most lost time" bars={worst()} />
          </Show>
        </div>
      </Show>

      <section class="timeline">
        <div class="section-head">
          <h2>Line timeline</h2>
          <label class="field">
            <span>Line</span>
            <select value={lineId() ?? ""} onChange={(e) => { setLine(Number(e.currentTarget.value)); history.replaceState(null, "", `#/losses?line=${e.currentTarget.value}`); }}>
              <For each={lines()}>{([id, name]) => <option value={id}>{name}</option>}</For>
            </select>
          </label>
        </div>
        <Show when={timeline.data} fallback={<Status q={[timeline]} what="the timeline" />}>
          <Gantt data={timeline.data!} labels={labels()} title={`Lamp states, ${dateTime(tlRange().from)} to ${dateTime(tlRange().to)}`} />
          <ul class="legend" aria-label="Lamp colours">
            <For each={meta.data?.colors ?? []}>
              {(c) => <li><Swatch hex={c.hex} code={c.code} /> {labels().stateOfColor(c.id)?.name ?? c.code}</li>}
            </For>
          </ul>
        </Show>
      </section>
    </section>
  );
}
