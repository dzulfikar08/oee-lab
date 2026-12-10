// Definitions are data: every change is a new versioned row. Raw events are never touched.
import { createMemo, createSignal, For, Show } from "solid-js";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { api, type TimeClass } from "../api";
import { Lamp } from "../Lamp";
import { useDefinitions, useLabels, useMeta, CLASS_LABEL, CLASS_PHRASE, dateTime, when as whenStr, pct, day } from "../lib";
import { Status } from "./Floor";

const HOUR = 36e5;
const thisHour = () => new Date(Math.floor(Date.now() / HOUR) * HOUR).toISOString();

// datetime-local works in the browser's zone; the plant runs on Singapore time (UTC+8, no DST).
const toLocalInput = (iso: string) => new Date(Date.parse(iso) + 8 * HOUR).toISOString().slice(0, 13) + ":00";
const fromLocalInput = (v: string) => new Date(Date.parse(v + ":00Z") - 8 * HOUR).toISOString();

export default function Definitions() {
  const meta = useMeta();
  const defs = useDefinitions();
  const labels = useLabels();
  const qc = useQueryClient();

  const [kind, setKind] = createSignal<"color" | "rule">("color");
  const [colorId, setColorId] = createSignal(5);
  const [stateId, setStateId] = createSignal(6);
  const [timeClass, setTimeClass] = createSignal<TimeClass>("planned_stop");
  const [when, setWhen] = createSignal<"now" | "earlier">("now");
  const [earlier, setEarlier] = createSignal(toLocalInput(new Date(Date.now() - 7 * 24 * HOUR).toISOString()).slice(0, 11) + "06:00");
  const [reason, setReason] = createSignal("");
  const [done, setDone] = createSignal<string | null>(null);

  const add = createMutation(() => ({
    mutationFn: () => {
      const valid_from = when() === "now" ? thisHour() : fromLocalInput(earlier());
      return kind() === "color"
        ? api.addColorMap({ color_id: colorId(), state_id: stateId(), valid_from, reason: reason() })
        : api.addStateRule({ state_id: stateId(), time_class: timeClass(), valid_from, reason: reason() });
    },
    onSuccess: (row: any) => {
      setDone(`Version ${row.version} added, valid from ${dateTime(row.valid_from)}. Reports asked for an earlier version still return the earlier numbers.`);
      setReason("");
      qc.invalidateQueries({ queryKey: ["definitions"] });
      qc.invalidateQueries({ queryKey: ["report"] });
    },
  }));

  const history = createMemo(() => {
    const d = defs.data;
    if (!d) return [];
    return [
      ...d.colorMap.map((r) => ({ ...r, what: "colour" as const })),
      ...d.stateRules.map((r) => ({ ...r, what: "rule" as const })),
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
            <thead><tr><th>Lamp</th><th>Means</th><th>In OEE</th><th>Since</th><th>Version</th></tr></thead>
            <tbody>
              <For each={meta.data!.colors}>
                {(c) => {
                  const row = () => [...defs.data!.colorMap].reverse().find((r) => r.color_id === c.id && Date.parse(r.valid_from) <= Date.now());
                  const cls = () => labels().classOfColor(c.id);
                  return (
                    <tr>
                      <td class="lamp-cell"><Lamp code={c.code} hex={c.hex} size="s" /> {c.code.charAt(0) + c.code.slice(1).toLowerCase()}</td>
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

        <form class="defs-form" onSubmit={submit}>
          <h2>Add a definition</h2>
          <div class="seg-control" role="radiogroup" aria-label="What to change">
            <button type="button" role="radio" aria-checked={kind() === "color"} classList={{ on: kind() === "color" }} onClick={() => setKind("color")}>What a colour means</button>
            <button type="button" role="radio" aria-checked={kind() === "rule"} classList={{ on: kind() === "rule" }} onClick={() => setKind("rule")}>How a state counts</button>
          </div>
          <Show when={kind() === "color"}>
            <label class="field"><span>Lamp colour</span>
              <select value={colorId()} onChange={(e) => setColorId(Number(e.currentTarget.value))}>
                <For each={meta.data!.colors}>{(c) => <option value={c.id}>{c.code.toLowerCase()}</option>}</For>
              </select>
            </label>
          </Show>
          <label class="field"><span>{kind() === "color" ? "Now means" : "State"}</span>
            <select value={stateId()} onChange={(e) => setStateId(Number(e.currentTarget.value))}>
              <For each={meta.data!.states}>{(s) => <option value={s.id}>{s.name}</option>}</For>
            </select>
          </label>
          <Show when={kind() === "rule"}>
            <label class="field"><span>Counts as</span>
              <select value={timeClass()} onChange={(e) => setTimeClass(e.currentTarget.value as TimeClass)}>
                <For each={Object.entries(CLASS_LABEL)}>{([k, v]) => <option value={k}>{v}</option>}</For>
              </select>
            </label>
          </Show>
          <fieldset class="field">
            <legend>Valid from</legend>
            <label class="radio"><input type="radio" name="when" checked={when() === "now"} onChange={() => setWhen("now")} /> The start of this hour ({dateTime(thisHour())})</label>
            <label class="radio"><input type="radio" name="when" checked={when() === "earlier"} onChange={() => setWhen("earlier")} /> An earlier hour, which restates past reports</label>
            <Show when={when() === "earlier"}>
              <input type="datetime-local" step="3600" value={earlier()} onInput={(e) => setEarlier(e.currentTarget.value.slice(0, 13) + ":00")} aria-label="Valid from, plant time" />
            </Show>
          </fieldset>
          <label class="field"><span>Reason (kept in the history)</span>
            <input type="text" required maxLength={300} value={reason()} onInput={(e) => setReason(e.currentTarget.value)} placeholder="Why this changes, and who decided" />
          </label>
          <button type="submit" class="primary" disabled={add.isPending}>{add.isPending ? "Adding…" : "Add definition"}</button>
          <Show when={add.isError}><p class="error" role="alert">{(add.error as Error).message}</p></Show>
          <Show when={done()}><p class="ok" role="status">{done()}</p></Show>
        </form>

        <div class="defs-effect">
          <h2>Effect of version {latest()} on plant OEE, last 14 days</h2>
          <p class="hint">
            Same raw events, read with two definition versions. Nothing was rewritten: version {previous()} still gives its numbers.
            <Show when={history()[0]?.recorded_by === "seed"}> No change has been added since the initial definitions yet, so both columns match.</Show>
          </p>
          <Show when={after.data && before.data} fallback={<Status q={[before, after]} what="the comparison" />}>
            <table class="data">
              <thead><tr><th>Day</th><th>Version {previous()}</th><th>Version {latest()}</th><th>Change</th></tr></thead>
              <tbody>
                <For each={compare()}>
                  {(r) => {
                    const d = () => (r.after.oee ?? 0) - (r.before?.oee ?? 0);
                    return (
                      <tr>
                        <td>{day(r.bucket)}</td><td>{pct(r.before?.oee)}</td><td>{pct(r.after.oee)}</td>
                        <td>{Math.abs(d()) < 0.0005 ? "same" : `${d() > 0 ? "+" : "−"}${(Math.abs(d()) * 100).toFixed(1)} pts`}</td>
                      </tr>
                    );
                  }}
                </For>
              </tbody>
            </table>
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
                      ? `${labels().color.get((h as any).color_id)?.code.toLowerCase()} lamp means ${labels().state.get((h as any).state_id)?.name}`
                      : `${labels().state.get(h.state_id)?.name} ${CLASS_PHRASE[(h as any).time_class as TimeClass]}`}
                  </span>
                  <span class="h-from">valid from {whenStr(h.valid_from)}</span>
                  <span class="h-reason">“{h.reason}”, by {h.recorded_by}, recorded {whenStr(h.recorded_at)}</span>
                </li>
              )}
            </For>
          </ol>
        </div>
      </section>
    </Show>
  );
}
