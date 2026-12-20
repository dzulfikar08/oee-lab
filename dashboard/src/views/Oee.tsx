// OEE by period: trend, A/P/Q breakdown, and machines ranked for the same range.
import { createMemo, createSignal, For, Show } from "solid-js";
import { createQuery } from "@tanstack/solid-query";
import { api, type Grain } from "../api";
import { LineChart } from "../charts/Line";
import { useLabels, useDefinitions, pct, hours, num, bucketLabel } from "../lib";
import { Status } from "../ui/Status";
import { Select } from "../ui/Select";

const GRAINS: { g: Grain; label: string; span: string; days: number }[] = [
  { g: "hour", label: "Hour", span: "last 24 hours", days: 1 },
  { g: "shift", label: "Shift", span: "last 7 days", days: 7 },
  { g: "day", label: "Day", span: "last 30 days", days: 30 },
  { g: "week", label: "Week", span: "last 26 weeks", days: 182 },
];

export const [grain, setGrain] = createSignal<Grain>("shift");
export const [version, setVersion] = createSignal<number | null>(null);

function rangeFor(g: Grain) {
  const H = 36e5;
  const to = Math.ceil(Date.now() / H) * H;
  const days = GRAINS.find((x) => x.g === g)!.days;
  return { from: new Date(to - days * 24 * H).toISOString(), to: new Date(to).toISOString() };
}

export default function Oee() {
  const labels = useLabels();
  const defs = useDefinitions();
  const [machine, setMachine] = createSignal<number | null>(null);
  const [showTable, setShowTable] = createSignal(false);
  const [sortAsc, setSortAsc] = createSignal(true);
  const range = createMemo(() => rangeFor(grain()));

  const trend = createQuery(() => ({
    queryKey: ["report", "trend", grain(), range().from, machine(), version()],
    queryFn: () => api.report({ grain: grain(), ...range(), by: "plant", machine: machine(), version: version() }),
    placeholderData: (prev) => prev,
  }));
  const total = createQuery(() => ({
    queryKey: ["report", "total", grain(), range().from, machine(), version()],
    queryFn: () => api.report({ grain: "all", ...range(), by: "machine", version: version() }),
    placeholderData: (prev) => prev,
  }));

  // Periods that have ended. The one still running is left out of the charts: a half-finished
  // shift next to finished ones reads as a collapse.
  const LEN: Record<Grain, number> = { hour: 36e5, shift: 8 * 36e5, day: 24 * 36e5, week: 7 * 24 * 36e5, all: Infinity };
  const closed = createMemo(() => (trend.data?.rows ?? []).filter((r) => Date.parse(r.bucket) + LEN[grain()] <= Date.now()));
  const points = (k: "oee" | "availability" | "performance" | "quality") =>
    closed().map((r) => ({
      label: bucketLabel(grain(), r.bucket),
      value: r[k],
      detail: k === "oee" ? `Run ${hours(r.run_s)}, losses ${hours(r.unplanned_s)}, ${num(r.good)} good parts` : undefined,
    }));

  // One row per machine for the whole range, computed by the server's formula.
  const machines = createMemo(() => {
    const rows = [...(total.data?.rows ?? [])];
    rows.sort((x, y) => ((x.oee ?? -1) - (y.oee ?? -1)) * (sortAsc() ? 1 : -1));
    return rows;
  });

  const latest = createMemo(() => closed()[closed().length - 1]);
  const machineName = () => (machine() ? labels().machine.get(machine()!)?.code : "Whole plant");

  return (
    <section class="report">
      <div class="filters" role="group" aria-label="Report filters">
        <div class="seg-control" role="radiogroup" aria-label="Period">
          <For each={GRAINS}>
            {(x) => (
              <button type="button" role="radio" aria-checked={grain() === x.g} classList={{ on: grain() === x.g }} onClick={() => setGrain(x.g)}>
                {x.label}
              </button>
            )}
          </For>
        </div>
        <Select
          label="Machine"
          class="w-machine"
          value={machine() ?? 0}
          onChange={(v) => setMachine(v || null)}
          options={[{ value: 0, label: "Whole plant" }, ...[...labels().machine.values()].map((m) => ({ value: m.id, label: m.code, hint: m.name }))]}
        />
        <Select
          label="Definitions"
          value={version() ?? 0}
          onChange={(v) => setVersion(v || null)}
          options={[
            { value: 0, label: `Latest, version ${defs.data?.version ?? ""}` },
            ...[...(defs.data?.colorMap ?? []), ...(defs.data?.stateRules ?? [])]
              .sort((a, b) => b.version - a.version)
              .slice(1)
              .map((d) => ({ value: d.version, label: `As of version ${d.version}`, hint: d.reason })),
          ]}
        />
        <span class="filters-note">
          {GRAINS.find((x) => x.g === grain())!.span}
          {trend.data ? `, query ${trend.data.ms} ms${trend.data.source === "clickhouse" ? " (ClickHouse, raw events)" : ""}` : ""}
        </span>
      </div>

      <Show when={trend.data} fallback={<Status q={[trend]} what="the report" />}>
        <div class="report-grid">
          <div class="report-hero">
            <div class="kpi-caption">
              {machineName()}, last full {grain()} ({latest() ? bucketLabel(grain(), latest()!.bucket) : "none"})
            </div>
            <div class="kpi-hero">{pct(latest()?.oee)}</div>
            <dl class="apq">
              <div>
                <dt>Availability</dt>
                <dd>{pct(latest()?.availability)}</dd>
              </div>
              <div>
                <dt>Performance</dt>
                <dd>{pct(latest()?.performance)}</dd>
              </div>
              <div>
                <dt>Quality</dt>
                <dd>{pct(latest()?.quality)}</dd>
              </div>
            </dl>
            <p class="formula">
              OEE = Availability × Performance × Quality. Availability is run time over planned time; what counts as planned follows the definitions{version() ? ` as of version ${version()}` : ""}.
            </p>
          </div>
          <div class="report-trend">
            <LineChart title={`OEE per ${grain()}, ${machineName()}, finished ${grain()}s only`} points={points("oee")} format={pct} height={260} />
          </div>
          <div class="apq-multiples">
            <LineChart compact title="Availability" points={points("availability")} format={pct} height={120} />
            <LineChart compact title="Performance" points={points("performance")} format={pct} height={120} />
            <LineChart compact title="Quality" points={points("quality")} format={pct} height={120} />
          </div>
        </div>

        <div class="table-toggle">
          <button type="button" class="link" aria-expanded={showTable()} onClick={() => setShowTable(!showTable())}>
            {showTable() ? "Hide" : "Show"} the numbers behind the chart
          </button>
        </div>
        <Show when={showTable()}>
          <table class="data">
            <thead>
              <tr>
                <th>Period</th>
                <th>OEE</th>
                <th>Availability</th>
                <th>Performance</th>
                <th>Quality</th>
                <th>Run</th>
                <th>Losses</th>
                <th>Outside planned</th>
                <th>Good</th>
                <th>Scrap</th>
                <th>Rework</th>
              </tr>
            </thead>
            <tbody>
              <For each={[...(trend.data?.rows ?? [])].reverse()}>
                {(r) => (
                  <tr>
                    <td>{bucketLabel(grain(), r.bucket)}</td>
                    <td>{pct(r.oee)}</td>
                    <td>{pct(r.availability)}</td>
                    <td>{pct(r.performance)}</td>
                    <td>{pct(r.quality)}</td>
                    <td>{hours(r.run_s)}</td>
                    <td>{hours(r.unplanned_s)}</td>
                    <td>{hours(r.planned_stop_s)}</td>
                    <td>{num(r.good)}</td>
                    <td>{num(r.reject)}</td>
                    <td>{num(r.rework)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </Show>
      </Show>

      <section class="ranking">
        <div class="section-head">
          <h2>Machines, {GRAINS.find((x) => x.g === grain())!.span}</h2>
          <button type="button" class="link" onClick={() => setSortAsc(!sortAsc())}>
            {sortAsc() ? "Lowest OEE first" : "Highest OEE first"}
          </button>
        </div>
        <Show when={total.data} fallback={<Status q={[total]} what="the machine ranking" />}>
          <Show when={machines().length} fallback={<p class="empty">No machine data in this range yet. Import history or let the machines run for an hour.</p>}>
            <table class="data rank">
              <thead>
                <tr>
                  <th>Machine</th>
                  <th>OEE</th>
                  <th class="bar-col" aria-hidden="true"></th>
                  <th>Availability</th>
                  <th>Performance</th>
                  <th>Quality</th>
                  <th>Lost time</th>
                  <th>Good parts</th>
                </tr>
              </thead>
              <tbody>
                <For each={machines().slice(0, 20)}>
                  {(m) => (
                    <tr>
                      <td>
                        <button
                          type="button"
                          class="link"
                          onClick={() => {
                            setMachine(m.machine_id);
                            window.scrollTo({ top: 0, behavior: "smooth" });
                          }}
                        >
                          {labels().machine.get(m.machine_id!)?.code}
                        </button>
                      </td>
                      <td>{pct(m.oee)}</td>
                      <td class="bar-col">
                        <div class="inline-bar">
                          <div style={{ width: `${Math.min(100, (m.oee ?? 0) * 100)}%` }} />
                        </div>
                      </td>
                      <td>{pct(m.availability)}</td>
                      <td>{pct(m.performance)}</td>
                      <td>{pct(m.quality)}</td>
                      <td>{hours(m.unplanned_s)}</td>
                      <td>{num(m.good)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </Show>
        </Show>
      </section>
    </section>
  );
}
