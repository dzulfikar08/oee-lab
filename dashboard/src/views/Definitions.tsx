// Definitions are data: every change is a new versioned row. Raw events are never touched.
import { createMemo, createSignal, For, Show } from "solid-js";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { api, type TimeClass } from "../api";
import { Lamp } from "../Lamp";
import { useDefinitions, useLabels, useMeta, CLASS_LABEL, CLASS_PHRASE, dateTime, when as whenStr, pct, day } from "../lib";
import { Status } from "../ui/Status";
import { Select } from "../ui/Select";
import { HourPicker } from "../ui/HourPicker";

const HOUR = 36e5;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const thisHour = () => new Date(Math.floor(Date.now() / HOUR) * HOUR).toISOString();

// Plant time is Singapore (UTC+8, no daylight saving): shift an instant to read its local fields.
const toLocalInput = (iso: string) => new Date(Date.parse(iso) + 8 * HOUR).toISOString().slice(0, 13) + ":00";

export default function Definitions() {
  const meta = useMeta();
  const defs = useDefinitions();
  const labels = useLabels();
  const qc = useQueryClient();

  const [kind, setKind] = createSignal<"color" | "rule" | "supply">("color");
  const [supplyId, setSupplyId] = createSignal(3);
  const [colorId, setColorId] = createSignal(5);
  const [stateId, setStateId] = createSignal(6);
  const [timeClass, setTimeClass] = createSignal<TimeClass>("planned_stop");
  const [when, setWhen] = createSignal<"now" | "earlier">("now");
  // Default for a restatement: the morning shift a week ago (06:00 plant time).
  const [earlier, setEarlier] = createSignal(new Date(Date.parse(toLocalInput(new Date(Date.now() - 7 * 24 * HOUR).toISOString()).slice(0, 11) + "06:00:00Z") - 8 * HOUR).toISOString());
  const [reason, setReason] = createSignal("");
  const [done, setDone] = createSignal<string | null>(null);

  const add = createMutation(() => ({
    mutationFn: () => {
      const valid_from = when() === "now" ? thisHour() : earlier();
      if (kind() === "color") return api.addColorMap({ color_id: colorId(), state_id: stateId(), valid_from, reason: reason() });
      if (kind() === "supply") return api.addSupplyMap({ supply_id: supplyId(), state_id: stateId(), valid_from, reason: reason() });
      return api.addStateRule({ state_id: stateId(), time_class: timeClass(), valid_from, reason: reason() });
    },
    onSuccess: (row: any) => {
      setDone(`Version ${row.version} added, valid from ${dateTime(row.valid_from)}. Reports asked for an earlier version still return the earlier numbers.`);
      setReason("");
      // Not awaited (the mutation is done): background refetches; a failed one shows as that query's error.
      void qc.invalidateQueries({ queryKey: ["definitions"] });
      void qc.invalidateQueries({ queryKey: ["report"] });
    },
  }));

  const history = createMemo(() => {
    const d = defs.data;
    if (!d) return [];
    return [
      ...d.colorMap.map((r) => ({ ...r, what: "colour" as const })),
      ...d.stateRules.map((r) => ({ ...r, what: "rule" as const })),
      ...(d.supplyMap ?? []).map((r) => ({ ...r, what: "supply" as const })),
    ].sort((a, b) => b.version - a.version);
  });
  const latest = () => defs.data?.version ?? 0;
  const previous = () => history()[1]?.version ?? null;

  // The effect of the newest row: plant OEE per day under the version before it and under the latest.
  const range = () => {
    const to = Math.ceil(Date.now() / HOUR) * HOUR;
    return { from: new Date(to - 14 * 24 * HOUR).toISOString(), to: new Date(to).toISOString() };
  };
  const before = createQuery(() => ({
    queryKey: ["report", "def-before", previous()],
    enabled: previous() !== null,
    queryFn: () => api.report({ grain: "day", ...range(), version: previous() }),
  }));
  const after = createQuery(() => ({
    queryKey: ["report", "def-after", latest()],
    enabled: latest() > 0,
    queryFn: () => api.report({ grain: "day", ...range(), version: latest() }),
  }));
  const compare = createMemo(() => {
    const b = new Map(before.data?.rows.map((r) => [r.bucket, r]) ?? []);
    return (after.data?.rows ?? []).map((a) => ({ bucket: a.bucket, after: a, before: b.get(a.bucket) })).reverse();
  });

  const submit = (e: Event) => {
    e.preventDefault();
    setDone(null);
    add.mutate();
  };

  return (
    <Show when={defs.data && meta.data} fallback={<Status q={[defs, meta]} what="definitions" />}>
      <section class="defs">
        <div class="defs-current">
          <h2>What each lamp colour means now</h2>
          <table class="data">
            <thead>
              <tr>
                <th>Lamp</th>
                <th>Means</th>
                <th>In OEE</th>
                <th>Since</th>
                <th>Version</th>
              </tr>
            </thead>
            <tbody>
              <For each={meta.data!.colors}>
                {(c) => {
                  const row = () => [...defs.data!.colorMap].reverse().find((r) => r.color_id === c.id && Date.parse(r.valid_from) <= Date.now());
                  const cls = () => labels().classOfColor(c.id);
                  return (
                    <tr>
                      <td class="lamp-cell">
                        <Lamp code={c.code} hex={c.hex} size="s" /> {c.code.charAt(0) + c.code.slice(1).toLowerCase()}
                      </td>
                      <td>{labels().stateOfColor(c.id)?.name}</td>
                      <td classList={{ "class-loss": cls() === "unplanned_stop" }}>{cls() ? CLASS_LABEL[cls()!] : ""}</td>
                      <td>{row() ? whenStr(row()!.valid_from) : ""}</td>
                      <td>{row()?.version}</td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </div>

        <div class="defs-current defs-power">
          <h2>When the EMS reports no power</h2>
          <p class="hint">The energy monitoring system decides these, whatever the lamp last showed. Without EMS data the lamp decides and the time is marked as unverified.</p>
          <table class="data">
            <thead>
              <tr>
                <th>EMS reports</th>
                <th>Means</th>
                <th>In OEE</th>
              </tr>
            </thead>
            <tbody>
              <For each={(meta.data!.supplies ?? []).filter((x) => x.energized === false)}>
                {(x) => {
                  const cls = () => labels().supplyState.get(x.id)?.time_class;
                  return (
                    <tr>
                      <td>{x.name}</td>
                      <td>{labels().stateOfSupply(x.id)?.name}</td>
                      <td classList={{ "class-loss": cls() === "unplanned_stop" }}>{cls() ? CLASS_LABEL[cls()!] : ""}</td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </div>

        <form class="defs-form" onSubmit={submit}>
          <h2>Add a definition</h2>
          <div class="seg-control" role="radiogroup" aria-label="What to change">
            <button type="button" role="radio" aria-checked={kind() === "color"} classList={{ on: kind() === "color" }} onClick={() => setKind("color")}>
              What a colour means
            </button>
            <button type="button" role="radio" aria-checked={kind() === "supply"} classList={{ on: kind() === "supply" }} onClick={() => setKind("supply")}>
              What a power loss means
            </button>
            <button type="button" role="radio" aria-checked={kind() === "rule"} classList={{ on: kind() === "rule" }} onClick={() => setKind("rule")}>
              How a state counts
            </button>
          </div>
          <Show when={kind() === "color"}>
            <Select
              label="Lamp colour"
              value={colorId()}
              onChange={setColorId}
              options={meta.data!.colors.map((c) => ({ value: c.id, label: c.code.charAt(0) + c.code.slice(1).toLowerCase(), swatch: c.hex, hint: `now ${labels().stateOfColor(c.id)?.name ?? ""}` }))}
            />
          </Show>
          <Show when={kind() === "supply"}>
            <Select
              label="When the EMS reports"
              value={supplyId()}
              onChange={setSupplyId}
              options={(meta.data!.supplies ?? []).filter((x) => x.energized === false).map((x) => ({ value: x.id, label: x.name, hint: `now ${labels().stateOfSupply(x.id)?.name ?? ""}` }))}
            />
          </Show>
          <Select label={kind() === "rule" ? "State" : "Now means"} value={stateId()} onChange={setStateId} options={meta.data!.states.map((s) => ({ value: s.id, label: s.name }))} />
          <Show when={kind() === "rule"}>
            <Select label="Counts as" value={timeClass()} onChange={(v) => setTimeClass(v as TimeClass)} options={Object.entries(CLASS_LABEL).map(([k, v]) => ({ value: k, label: v }))} />
          </Show>
          <fieldset class="field">
            <legend>Valid from</legend>
            <label class="radio">
              <input type="radio" name="when" checked={when() === "now"} onChange={() => setWhen("now")} /> The start of this hour ({dateTime(thisHour())})
            </label>
            <label class="radio">
              <input type="radio" name="when" checked={when() === "earlier"} onChange={() => setWhen("earlier")} /> An earlier hour, which restates past reports
            </label>
            <Show when={when() === "earlier"}>
              <HourPicker label="First hour it applies to" value={earlier()} onChange={setEarlier} max={thisHour()} />
            </Show>
          </fieldset>
          <label class="field">
            <span>Reason (kept in the history)</span>
            <input type="text" required maxLength={300} value={reason()} onInput={(e) => setReason(e.currentTarget.value)} placeholder="Why this changes, and who decided" />
          </label>
          <button type="submit" class="primary" disabled={add.isPending}>
            {add.isPending ? "Adding…" : "Add definition"}
          </button>
          <Show when={add.isError}>
            <p class="error" role="alert">
              {(add.error as Error).message}
            </p>
          </Show>
          <Show when={done()}>
            <p class="ok" role="status">
              {done()}
            </p>
          </Show>
        </form>

        <div class="defs-effect">
          <h2>Effect of version {latest()} on plant OEE, last 14 days</h2>
          <p class="hint">
            Same raw events, read with two definition versions. Nothing was rewritten: version {previous()} still gives its numbers.
            <Show when={history()[0]?.recorded_by === "seed"}> No change has been added since the initial definitions yet, so both columns match.</Show>
          </p>
          <Show when={after.data && before.data} fallback={<Status q={[before, after]} what="the comparison" />}>
            <table class="data effect">
              <thead>
                <tr>
                  <th rowspan="2">Day</th>
                  <th colspan="2">OEE</th>
                  <th colspan="2">Availability</th>
                  <th colspan="2">Performance</th>
                </tr>
                <tr>
                  <th>v{previous()}</th>
                  <th>v{latest()}</th>
                  <th>v{previous()}</th>
                  <th>v{latest()}</th>
                  <th>v{previous()}</th>
                  <th>v{latest()}</th>
                </tr>
              </thead>
              <tbody>
                <For each={compare()}>
                  {(r) => {
                    // The new value, with the change in points when there is one.
                    const cell = (a: number | null | undefined, b: number | null | undefined) => {
                      const d = (b ?? 0) - (a ?? 0);
                      return (
                        <td classList={{ changed: Math.abs(d) >= 0.0005 }}>
                          {pct(b)}
                          <Show when={Math.abs(d) >= 0.0005}>
                            <span class="delta">
                              {d > 0 ? "+" : "−"}
                              {(Math.abs(d) * 100).toFixed(1)}
                            </span>
                          </Show>
                        </td>
                      );
                    };
                    return (
                      <tr>
                        <td>{day(r.bucket)}</td>
                        <td class="was">{pct(r.before?.oee)}</td>
                        {cell(r.before?.oee, r.after.oee)}
                        <td class="was">{pct(r.before?.availability)}</td>
                        {cell(r.before?.availability, r.after.availability)}
                        <td class="was">{pct(r.before?.performance)}</td>
                        {cell(r.before?.performance, r.after.performance)}
                      </tr>
                    );
                  }}
                </For>
              </tbody>
            </table>
            <p class="hint">
              Changed values show the difference in percentage points. Moving a state between run time and losses shifts Availability against Performance; OEE only moves when planned time changes.
            </p>
          </Show>
        </div>

        <div class="defs-history">
          <h2>History</h2>
          <ol class="history">
            <For each={history()}>
              {(h) => (
                <li>
                  <span class="h-version">v{h.version}</span>
                  <span class="h-what">
                    {h.what === "colour"
                      ? `${cap(
                          labels()
                            .color.get((h as any).color_id)
                            ?.code.toLowerCase() ?? "",
                        )} lamp means ${labels()
                          .state.get((h as any).state_id)
                          ?.name.toLowerCase()}`
                      : h.what === "supply"
                        ? `EMS "${labels()
                            .supply.get((h as any).supply_id)
                            ?.name.toLowerCase()}" means ${labels()
                            .state.get((h as any).state_id)
                            ?.name.toLowerCase()}`
                        : `${labels().state.get(h.state_id)?.name} ${CLASS_PHRASE[(h as any).time_class as TimeClass]}`}
                  </span>
                  <span class="h-from">valid from {whenStr(h.valid_from)}</span>
                  <span class="h-reason">
                    “{h.reason}”, by {h.recorded_by}, recorded {whenStr(h.recorded_at)}
                  </span>
                </li>
              )}
            </For>
          </ol>
        </div>
      </section>
    </Show>
  );
}
