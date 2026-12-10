// Keeps lamp_hourly current. Runs shortly after ingest wrote something (debounced),
// and once a minute so open intervals and hour boundaries are closed.
import type { Sql } from "./db";

export function startRollup(sql: Sql, onRefreshed: (rows: number, ms: number) => void) {
  let pending: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;

  const run = async () => {
    pending = null;
    if (running) { again = true; return; }
    running = true;
    try {
      const t0 = performance.now();
      const [{ n }] = await sql<{ n: number }[]>`select refresh_lamp_rollup() n`;
      onRefreshed(n, performance.now() - t0);
    } catch (e) {
      console.error("rollup refresh failed:", (e as Error).message);
    } finally {
      running = false;
      if (again) { again = false; poke(); }
    }
  };
  const poke = (delay = 2000) => { if (!pending) pending = setTimeout(run, delay); };
  const tick = setInterval(() => poke(0), 60_000);
  poke(0);
  return { poke, stop: () => { clearInterval(tick); if (pending) clearTimeout(pending); } };
}
