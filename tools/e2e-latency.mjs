// Measures machine -> dashboard latency in a real browser.
//  1. Passive: every lamp change the dashboard receives, (browser receive time - machine timestamp).
//  2. Forced: sets a lamp on the machine panel's API, then waits until the dashboard's map
//     for that machine shows the new colour in the DOM (MutationObserver). Publish time comes
//     from the machine's own response. Same host, same clock.
// Usage: [ONLY=SMT] node tools/e2e-latency.mjs [plantDashboardUrl] [machineUrl] [forcedChanges]
//   plant mx01: node tools/e2e-latency.mjs http://localhost:8080/mx01 http://localhost:8084
import { chromium } from "playwright";

const DASH = process.argv[2] ?? "http://localhost:8080/sg01";   // a plant's page
const MACH = process.argv[3] ?? "http://localhost:8081";
const N = Number(process.argv[4] ?? 50);
const COLORS = ["RED", "GREEN", "YELLOW", "BLUE", "WHITE"];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.goto(`${DASH}/#/floor`);
await page.waitForSelector("[data-code][data-color]");
await page.waitForTimeout(2000);
await page.evaluate(() => (window.__oeeLatency.length = 0));

// ONLY=SMT: only machines whose code starts with it (the CFX machines)
const machines = (await (await fetch(`${MACH}/api/machines`)).json()).filter((m) => m.machine.startsWith(process.env.ONLY ?? ""));
const forced = [];
for (let i = 0; i < N; i++) {
  const m = machines[Math.floor(Math.random() * machines.length)].machine;
  const color = COLORS[i % COLORS.length];
  const seen = page.evaluate(({ m, color }) => new Promise((resolve) => {
    const el = document.querySelector(`[data-code="${m}"]`);
    const start = el.getAttribute("data-seq");
    const obs = new MutationObserver(() => {
      if (el.getAttribute("data-seq") !== start && el.getAttribute("data-color") === color) {
        obs.disconnect();
        // Wait for the next frame so the change is painted, then report the wall-clock time.
        requestAnimationFrame(() => resolve(Date.now()));
      }
    });
    obs.observe(el, { attributes: true });
    setTimeout(() => { obs.disconnect(); resolve(null); }, 5000);
  }), { m, color });
  await page.waitForTimeout(20);   // the observer is in place
  const res = await (await fetch(`${MACH}/api/force`, { method: "POST", body: JSON.stringify({ machine: m, color }) })).json();
  const shown = await seen;
  if (shown) forced.push(shown - Date.parse(res.ts));
  await page.waitForTimeout(150);
}
await page.waitForTimeout(10_000);   // let passive traffic accumulate too
const passive = await page.evaluate(() => [...window.__oeeLatency]);
await browser.close();

const stats = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[s.length - 1] };
};
console.log(JSON.stringify({ forcedToPaintMs: stats(forced), receivedMs: stats(passive) }, null, 2));
