// Keeps the hourly rollups current: lamp_hourly and the open hours of part_count_hourly.
// Runs shortly after ingest wrote something (debounced), and once a minute so open
// intervals and hour boundaries are closed.
import type { Sql } from "./db";

export function startRollup(sql: Sql, onRefreshed: (rows: number, ms: number) => void) {
  let lateCountsFrom: number | null = null; // oldest part count seen since the last refresh
  let pending: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;

  const run = async () => {
    pending = null;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      const t0 = performance.now();
      const [{ n }] = await sql<{ n: number }[]>`select refresh_lamp_rollup() n`;
      // Part counts: materialize the last two hours and the open one (a CALL cannot run inside a function).
      const from = Math.min(lateCountsFrom ?? Infinity, Date.now() - 2 * 36e5);
      lateCountsFrom = null;
      await sql`call refresh_continuous_aggregate('part_count_hourly',
                  date_bin('1 hour', ${new Date(from).toISOString()}::timestamptz, '2000-01-01'),
                  date_bin('1 hour', now(), '2000-01-01') + interval '1 hour')`;
      onRefreshed(n, performance.now() - t0);
    } catch (e) {
      console.error("rollup refresh failed:", (e as Error).message);
    } finally {
      running = false;
      if (again) {
        again = false;
        poke();
      }
    }
  };
  const poke = (delay = 2000) => {
    if (!pending) pending = setTimeout(run, delay);
  };
  const tick = setInterval(() => poke(0), 60_000);
  poke(0);
  const countsFrom = (t: number | null) => {
    if (t !== null && t < (lateCountsFrom ?? Infinity)) lateCountsFrom = t;
  };
  return {
    poke,
    countsFrom,
    stop: () => {
      clearInterval(tick);
      if (pending) clearTimeout(pending);
    },
  };
}
