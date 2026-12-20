// What the EMS says about power right now. Shown on the floor screens above everything else.
// It only repeats the EMS: when the EMS is quiet it says so instead of guessing.
import { createMemo, For, Show } from "solid-js";
import { useMeta, usePower, clock, time, dur } from "../lib";

const CAUSE: Record<number, string> = { 3: "utility supply lost", 4: "breaker tripped", 5: "isolated on purpose", 6: "cause unknown" };

export function PowerBanner() {
  const meta = useMeta();
  const power = usePower();
  const view = createMemo(() => {
    const m = meta.data;
    if (!m) return { dead: [], quiet: [] };
    const stale = (m.plant.ems_stale_after_s ?? 900) * 1000;
    const p = power.data ?? {};
    const fresh = (id: number) => p[id] && clock() - Date.parse(p[id].ts) <= stale;
    const byId = new Map(m.feeders.map((f) => [f.id, f]));
    const isDead = (id: number) => fresh(id) && p[id].supply_id !== 1;
    // Report the highest dead feeder only: its children are dead because of it.
    const dead = m.feeders.filter((f) => isDead(f.id) && !(f.parent_id && isDead(f.parent_id)));
    const below = (id: number): number[] => [id, ...m.feeders.filter((f) => f.parent_id === id).flatMap((f) => below(f.id))];
    return {
      dead: dead.map((f) => ({
        f,
        cause: p[f.id].supply_id,
        since: p[f.id].ts,
        machines: m.machines.filter((x) => x.feeder_id !== null && below(f.id).includes(x.feeder_id)).length,
      })),
      quiet: m.feeders.filter((f) => !fresh(f.id)).map((f) => ({ f, last: p[f.id]?.ts ?? null })),
      byId,
    };
  });
  // When a dead feeder's report is the outage start we only know "since the last change we saw".
  return (
    <Show when={view().dead.length || view().quiet.length}>
      <div class="power-banner" role="status" aria-live="polite">
        <For each={view().dead}>
          {(d) => (
            <p class="pb-dead">
              <strong>No power: {d.f.name}</strong>, {CAUSE[d.cause] ?? "no power"}. {d.machines} machines without power.
              <span class="pb-meta"> Last EMS report {time(d.since)}.</span>
            </p>
          )}
        </For>
        <Show when={view().quiet.length}>
          <p class="pb-quiet">
            <strong>No EMS data</strong> for{" "}
            {view().quiet.length === (meta.data?.feeders.length ?? 0)
              ? "any feeder"
              : view()
                  .quiet.map((q) => q.f.code)
                  .join(", ")}
            {view().quiet[0]?.last ? ` since ${time(view().quiet[0].last!)} (${dur((clock() - Date.parse(view().quiet[0].last!)) / 1000)})` : ""}. Power state unknown: lamps are shown as last
            reported, and reports mark this time as unverified.
          </p>
        </Show>
      </div>
    </Show>
  );
}
