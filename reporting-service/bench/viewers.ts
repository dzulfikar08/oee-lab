// Simulated dashboard viewers of one plant, as the dashboard behaves (dashboard/src/live.ts):
// every viewer holds the event stream; viewers on a report page fetch its queries when they open
// it and again after a rollup notice, at most every 15 s. Half look at the OEE page (shift trend
// and machines over 7 days), half at Losses (the last 24 hours and the first line's timeline),
// the pages' defaults. Floor viewers only hold the stream.
//   bun bench/viewers.ts <base=http://localhost:8080/api/sg01> <report viewers> <floor viewers> <seconds>
// Viewers start spread over the first 15 s. Prints one JSON line: requests, latency, cache hits
// (x-cache), errors and events received. Bun's fetch holds at most 256 requests at once by
// default (a held stream counts): run with BUN_CONFIG_MAX_HTTP_REQUESTS above the viewer count.
export {};
const [BASE = "http://localhost:8080/api/sg01", R = "50", F = "0", S = "120"] = process.argv.slice(2);
const reports = Number(R), floors = Number(F), seconds = Number(S);
const H = 36e5;

const meta = await (await fetch(`${BASE}/meta`)).json() as { machines: { line_id: number }[] };
const line = meta.machines[0].line_id;
const now = () => Math.ceil(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();
const qs = (p: Record<string, string | number>) => new URLSearchParams(Object.entries(p).map(([k, v]) => [k, String(v)])).toString();
const pages: Record<string, () => string[]> = {
  oee: () => {
    const to = now(), from = to - 7 * 24 * H;
    return [`/report?${qs({ grain: "shift", from: iso(from), to: iso(to), by: "plant" })}`,
            `/report?${qs({ grain: "all", from: iso(from), to: iso(to), by: "machine" })}`];
  },
  losses: () => {
    const to = now(), from = to - 24 * H;
    return [`/losses?${qs({ from: iso(from), to: iso(to) })}`,
            `/timeline?${qs({ from: iso(from), to: iso(to), line })}`];
  },
};

const lat: number[] = [];
const why = new Map<string, number>();   // errors by request and message
const fail = (what: string) => { errors++; what = what.slice(0, 80); why.set(what, (why.get(what) ?? 0) + 1); };
let requests = 0, errors = 0, hits = 0, stale = 0, events = 0, rollups = 0;
const endAt = Date.now() + seconds * 1000;
const ctl = new AbortController();

async function load(paths: string[]) {
  await Promise.all(paths.map(async (p) => {
    const t0 = performance.now();
    try {
      const r = await fetch(BASE + p, { signal: ctl.signal });
      await r.arrayBuffer();
      if (!r.ok) throw new Error(String(r.status));
      if (r.headers.get("x-cache") === "hit") hits++;
      else if (r.headers.get("x-cache") === "stale") stale++;
      lat.push(performance.now() - t0);
      requests++;
    } catch (e) { if (!ctl.signal.aborted) fail(`${p.split("?")[0]} ${(e as Error).message}`); }
  }));
}

async function viewer(page: string | null) {
  await Bun.sleep(Math.random() * 15_000);   // people open the page at different times
  let last = 0;
  if (page) { last = Date.now(); await load(pages[page]()); }
  const res = await fetch(`${BASE}/stream`, { signal: ctl.signal }).catch((e) => (e as Error).message);
  if (typeof res === "string" || !res.ok || !res.body) { fail(`/stream ${typeof res === "string" ? res : res.status}`); return; }
  const dec = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const msg = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!msg.startsWith("event:")) continue;
        events++;
        if (msg.startsWith("event: rollup")) {
          rollups++;
          if (page && Date.now() - last >= 15_000 && Date.now() < endAt) { last = Date.now(); load(pages[page]()); }
        }
      }
    }
  } catch { /* aborted at the end */ }
}

const all = [
  ...Array.from({ length: reports }, (_, i) => viewer(i % 2 ? "losses" : "oee")),
  ...Array.from({ length: floors }, () => viewer(null)),
];
await Bun.sleep(seconds * 1000);
ctl.abort();
await Promise.allSettled(all);
lat.sort((a, b) => a - b);
const pct = (p: number) => lat.length ? +lat[Math.min(lat.length - 1, Math.floor(lat.length * p / 100))].toFixed(1) : null;
console.log(JSON.stringify({
  reports, floors, seconds, requests, errors, cacheHits: hits, cacheStale: stale,
  perSecond: +(requests / seconds).toFixed(1), p50: pct(50), p95: pct(95), max: pct(100),
  errorsBy: Object.fromEntries(why), events, rollupsPerViewer: +(rollups / Math.max(1, reports + floors)).toFixed(1),
}));
