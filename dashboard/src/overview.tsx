// All plants: one row per plant from its own reporting service (/api/<site>/summary). Each
// plant reports its production day and shift in its own calendar and timezone, so "today" is
// the plant's today. Refreshed every 30 s; nothing here is live per machine.
import { render } from "solid-js/web";
import { createResource, For, onCleanup, Show } from "solid-js";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "./styles.css";
import { plants } from "./site";
import { PlantPicker } from "./ui/PlantPicker";

type Kpi = { availability: number | null; performance: number | null; quality: number | null; oee: number | null; good: number; not_good: number } | null;
type Summary = {
  plant: { code: string; timezone: string; target_oee: number };
  calendar: { production_date: string; shift_no: number; shift_start: string; day_start: string };
  day: Kpi;
  shift: Kpi;
  machines: number;
  now: { running: number; unplanned_stop: number; planned_stop: number; unknown: number };
};
type Row = { site: string; s?: Summary; error?: string };

const pctFmt = new Intl.NumberFormat("en-GB", { style: "percent", maximumFractionDigits: 1, minimumFractionDigits: 1 });
const pct = (v: number | null | undefined) => (v === null || v === undefined ? "n/a" : pctFmt.format(v));
const num = (v: number) => new Intl.NumberFormat("en-GB").format(v);
const local = (tz: string, d: Date | string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, ...o }).format(new Date(d));
const SHIFT = ["", "1st", "2nd", "3rd"];

async function load(): Promise<Row[]> {
  const list = await plants();
  return Promise.all(
    list.map(async ({ site }) => {
      try {
        const r = await fetch(`/api/${site}/summary`);
        if (!r.ok) return { site, error: `not reachable (${r.status})` };
        return { site, s: (await r.json()) as Summary };
      } catch {
        return { site, error: "not reachable" };
      }
    }),
  );
}

function Overview() {
  const [rows, { refetch }] = createResource(load);
  const t = setInterval(refetch, 30_000);
  onCleanup(() => clearInterval(t));
  const total = () => (rows() ?? []).reduce((a, r) => a + (r.s?.machines ?? 0), 0);
  return (
    <>
      <header class="top">
        <div class="brand">
          <span class="brand-name">OEE lab</span>
          <PlantPicker />
        </div>
      </header>
      <main class="plants">
        <h1>All plants</h1>
        <p class="sub">
          Each plant in its own calendar: the production day and shift so far, in plant local time.
          <Show when={rows()}>
            {" "}
            {num(total())} machines in {rows()!.length} plants.
          </Show>
        </p>
        <Show when={rows()} fallback={<p class="muted">Loading…</p>}>
          <table>
            <thead>
              <tr>
                <th scope="col">Plant</th>
                <th scope="col">Local time</th>
                <th scope="col">Shift</th>
                <th scope="col">OEE today</th>
                <th scope="col">Availability</th>
                <th scope="col">Performance</th>
                <th scope="col">Quality</th>
                <th scope="col">OEE this shift</th>
                <th scope="col">Target</th>
                <th scope="col">Running now</th>
                <th scope="col">Stopped now</th>
              </tr>
            </thead>
            <tbody>
              <For each={rows()}>
                {(r) => (
                  <Show
                    when={r.s}
                    fallback={
                      <tr>
                        <th scope="row">
                          <a href={`/${r.site}/`}>{r.site}</a>
                        </th>
                        <td colspan="10" class="err">
                          Reporting service {r.error}
                        </td>
                      </tr>
                    }
                  >
                    {(s) => (
                      <tr>
                        <th scope="row">
                          <a href={`/${r.site}/`}>{r.site}</a> <span class="muted">{s().plant.timezone}</span>
                        </th>
                        <td>{local(s().plant.timezone, new Date(), { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })}</td>
                        <td>
                          {SHIFT[s().calendar.shift_no] ?? s().calendar.shift_no}, from {local(s().plant.timezone, s().calendar.shift_start, { hour: "2-digit", minute: "2-digit", hour12: false })}
                        </td>
                        <td class="oee">{pct(s().day?.oee)}</td>
                        <td>{pct(s().day?.availability)}</td>
                        <td>{pct(s().day?.performance)}</td>
                        <td>{pct(s().day?.quality)}</td>
                        <td>{pct(s().shift?.oee)}</td>
                        <td>{pct(s().plant.target_oee)}</td>
                        <td>
                          {num(s().now.running)} / {num(s().machines)}
                        </td>
                        <td>{num(s().now.unplanned_stop + s().now.planned_stop)}</td>
                      </tr>
                    )}
                  </Show>
                )}
              </For>
            </tbody>
          </table>
          <p class="note">From each plant's hourly rollups, refreshed every 30 seconds. Open a plant for its floor, counts and reports.</p>
        </Show>
      </main>
    </>
  );
}

export const start = () => render(() => <Overview />, document.getElementById("root")!);
