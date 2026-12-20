// Where the time went: downtime Pareto by state, worst machines, and a line timeline.
import { createMemo, createSignal, For, Show } from "solid-js";
import { API } from "../site";
import { createQuery } from "@tanstack/solid-query";
import { api } from "../api";
import { Bars } from "../charts/Bars";
import { Gantt } from "../charts/Gantt";
import { Swatch } from "../Lamp";
import { useLabels, useMeta, useNow, useDefinitions, hours, pct, num, dateTime } from "../lib";
import { Status, areaName } from "../ui/Status";
import { Select } from "../ui/Select";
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
  // The timeline reads raw events, so keep it to at most a day. Whole hours, like the other
  // reports, so every viewer asks for the same thing (the service shares the result); the
  // segments and the chart end at now.
  const tlRange = createMemo(() => {
    const r = range();
    return { from: new Date(Math.max(Date.parse(r.from), Date.parse(r.to) - 24 * 36e5)).toISOString(), to: r.to };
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
      const isPower = [...l.supplyState.values()].some((x) => x.state_id === r.state_id);
      if (isLoss) cum += r.seconds;
      return {
        key: r.state_id,
        // Power-loss states come from the EMS, not from a lamp colour: they get the hatch.
        label: isPower ? (
          <>
            <span class="swatch hatch" aria-hidden="true" /> {st?.name}
          </>
        ) : (
          <>
            <Swatch hex={c?.hex} code={c?.code} /> {st?.name}
          </>
        ),
        value: r.seconds,
        text: hours(r.seconds),
        note: isLoss ? `${num(r.entries)} stops, ${pct(cum / lossTotal)} cumulative` : "planned, not a loss",
        muted: !isLoss,
      };
    });
  });
  // How much of the time the EMS could vouch for. Shown so nobody mistakes lamp-only time for verified.
  const coverage = createMemo(() => {
    const rows = losses.data?.bySupply ?? [];
    const total = rows.reduce((a, r) => a + r.seconds, 0);
    if (!total) return null;
    const sum = (f: (id: number) => boolean) => rows.filter((r) => f(r.supply_id)).reduce((a, r) => a + r.seconds, 0);
    const unknownS = sum((id) => id === 2);
    return { on: sum((id) => id === 1) / total, off: sum((id) => id >= 3) / total, unknown: unknownS / total, unknownS };
  });
  // Why: the reasons operators gave, with the ISO 22400 time element each belongs to.
  const reasonBars = createMemo(() => {
    const l = labels();
    const rows = (losses.data?.byReason ?? []).filter((r) => r.time_class === "unplanned_stop");
    const byId = new Map<number, { seconds: number; entries: number }>();
    for (const r of rows) {
      const cur = byId.get(r.reason_id) ?? { seconds: 0, entries: 0 };
      byId.set(r.reason_id, { seconds: cur.seconds + r.seconds, entries: cur.entries + r.entries });
    }
    const total = [...byId.values()].reduce((a, r) => a + r.seconds, 0);
    return [...byId.entries()]
      .sort((a, b) => b[1].seconds - a[1].seconds)
      .slice(0, 12)
      .map(([id, r]) => {
        const rc = l.reason.get(id);
        return {
          key: id,
          label: <>{rc?.name ?? "No reason given"}</>,
          value: r.seconds,
          text: hours(r.seconds),
          note: `${rc ? rc.iso22400_element + ", " : ""}${pct(r.seconds / total)} of losses`,
          muted: !rc,
        };
      });
  });
  const mechanismBars = createMemo(() =>
    (losses.data?.byMechanism ?? []).map((r) => ({
      key: r.mechanism ?? "none",
      label: <>{r.mechanism ? `${r.mechanism} ${labels().mechanism.get(r.mechanism)?.name ?? ""}` : "Not coded"}</>,
      value: r.seconds,
      text: hours(r.seconds),
      note: `${num(r.events)} failures`,
    })),
  );
  const failureCsv = () => `${API}/failures?format=csv&from=${encodeURIComponent(range().from)}&to=${encodeURIComponent(range().to)}`;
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
              <button type="button" role="radio" aria-checked={span() === x.s} classList={{ on: span() === x.s }} onClick={() => setSpan(x.s)}>
                {x.label}
              </button>
            )}
          </For>
        </div>
        <span class="filters-note">
          {dateTime(range().from)} to {dateTime(range().to)}, definitions {version() ? `as of version ${version()}` : `version ${defs.data?.version ?? ""}`}
        </span>
      </div>

      <Show when={losses.data} fallback={<Status q={[losses]} what="losses" />}>
        <Show when={coverage()}>
          {(cv) => (
            <p class="coverage">
              Power data: the EMS vouched for {pct(cv().on)} of machine time{cv().off > 0 ? `, ${pct(cv().off)} without power` : ""}.
              <Show when={cv().unknown > 0}>
                {" "}
                {hours(cv().unknownS)} ({pct(cv().unknown)}) had no EMS data: the lamp decided there, unverified.
              </Show>
            </p>
          )}
        </Show>
        <div class="two-col">
          <Show when={pareto().length} fallback={<p class="empty">No stops recorded in this range.</p>}>
            <Bars title="Lost time by state, whole plant" bars={pareto()} caption="Sorted by hours. Grey rows are planned stops: they do not count against OEE under the current definitions." />
          </Show>
          <Show when={worst().length} fallback={<p class="empty">No machine lost time in this range.</p>}>
            <Bars title="Machines with the most lost time" bars={worst()} />
          </Show>
        </div>
      </Show>

      <Show when={losses.data}>
        <div class="two-col reasons">
          <Show when={reasonBars().length} fallback={<p class="empty">No stops with a reason in this range.</p>}>
            <Bars
              title="Lost time by stop reason (unplanned stops)"
              bars={reasonBars()}
              caption="Reasons come from the operators. ADOT down time, AUST setup, ADET delay: ISO 22400-2 time elements."
            />
          </Show>
          <div>
            <Show when={mechanismBars().length} fallback={<p class="empty">No failures recorded in this range.</p>}>
              <Bars title="Failures by ISO 14224 failure mechanism" bars={mechanismBars()} />
            </Show>
            <p class="chart-caption">
              <a href={failureCsv()} download="">
                Download the failure log
              </a>{" "}
              (CSV, one row per failure: machine, start, duration, ISO 14224 failure mode, mechanism, cause and the part that failed), the input for reliability analysis and predictive maintenance.
            </p>
          </div>
        </div>
      </Show>

      <section class="timeline">
        <div class="section-head">
          <h2>Line timeline</h2>
          <Select
            label="Line"
            value={lineId() ?? 0}
            onChange={(v) => {
              setLine(v);
              history.replaceState(null, "", `#/losses?line=${v}`);
            }}
            options={lines().map(([id, name]) => ({ value: id, label: name }))}
          />
        </div>
        <Show when={timeline.data} fallback={<Status q={[timeline]} what="the timeline" />}>
          <Gantt data={timeline.data!} labels={labels()} title={`Lamp states, ${dateTime(timeline.data!.from)} to ${dateTime(timeline.data!.to)}`} />
          <ul class="legend" aria-label="Lamp colours">
            <For each={meta.data?.colors ?? []}>
              {(c) => (
                <li>
                  <Swatch hex={c.hex} code={c.code} /> {labels().stateOfColor(c.id)?.name ?? c.code}
                </li>
              )}
            </For>
            <li>
              <span class="swatch hatch" aria-hidden="true" /> No power, per the EMS (whatever the lamp showed)
            </li>
            <li>
              <span class="swatch faded" aria-hidden="true" /> Faded: no EMS data, the lamp is unverified
            </li>
          </ul>
        </Show>
      </section>
    </section>
  );
}
