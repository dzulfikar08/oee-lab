// Takes the README screenshots at 2x from the running stack.
//   node tools/screenshots.mjs [outDir=docs/screenshots]
// Needs Playwright (npx playwright install chromium). Adds one definition (white lamp = no order,
// backdated a week) to show the before/after on the definitions screen.
import { chromium } from "playwright";

const OUT = process.argv[2] ?? "docs/screenshots";
const SKIP_DEFS = process.argv.includes("--skip-definitions");
const AFTER_ONLY = process.argv.includes("--definitions-after-only");
const DASH = process.env.DASH ?? "http://localhost:8080";
const MACH = process.env.MACH ?? "http://localhost:8081";
const browser = await chromium.launch();
const errors = [];
const page = async (w, h) => {
  const p = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 2 });
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  return p;
};
const shot = (p, name, opts = {}) => p.screenshot({ path: `${OUT}/${name}.png`, ...opts });

// 1. Live floor: the map with the route to the longest breakdown, then the line cards
let p = await page(1920, 1080);
await p.goto(`${DASH}/#/floor`);
await p.getByRole("radio", { name: "Map" }).click();
await p.waitForSelector(".attention");
await p.waitForTimeout(4000);
await shot(p, "floor-map");
await p.getByRole("radio", { name: "Lines" }).click();
await p.waitForSelector(".tile[data-color]");
await p.waitForTimeout(1500);
await shot(p, "floor");
await p.getByRole("radio", { name: "Map" }).click();

// 1c. Count board
await p.goto(`${DASH}/#/counts`);
await p.waitForSelector(".cb-table");
await p.waitForTimeout(3000);
await shot(p, "counts");

// 1a. A breaker trip on the assembly panel: that hall goes dark and the EMS banner names it.
await fetch(`${MACH}/api/outage`, { method: "POST", body: JSON.stringify({ feeder: "MDP-ASM", cause: "TRIP", minutes: 2 }) });
await p.goto(`${DASH}/#/floor`);
await p.waitForSelector(".power-banner");
await p.waitForTimeout(3000);
await shot(p, "floor-power-trip");

// 1b. Layout designer with a walkway selected
await p.goto(`${DASH}/#/layout`);
await p.waitForSelector("svg.plan.editing g.mach");
await p.waitForTimeout(1500);
await p.locator("svg.plan.editing polyline.walkway").nth(5).click({ force: true });
await p.waitForTimeout(300);
await shot(p, "layout-editor");

// 2. Side by side: see tools/side-by-side.mjs (iframes render wrongly at 2x in headless Chromium)

// 3. OEE report by shift, and by day
await p.goto(`${DASH}/#/oee`);
await p.waitForSelector(".report-hero");
await p.waitForTimeout(3000);
await shot(p, "oee-shift");
await p.getByRole("radio", { name: "Day" }).click();
await p.waitForTimeout(3000);
await shot(p, "oee-day");

// 4. Losses: Pareto and line timeline
await p.goto(`${DASH}/#/losses`);
await p.waitForSelector(".bars");
await p.getByRole("radio", { name: "Last 24 hours" }).click();
await p.waitForTimeout(3500);
await shot(p, "losses");
await p.locator(".timeline").scrollIntoViewIfNeeded();
await p.evaluate(() => window.scrollBy(0, -80));
await p.waitForTimeout(500);
await shot(p, "timeline");

// 5. Definitions before and after a backdated change
if (!SKIP_DEFS) {
await p.goto(`${DASH}/#/definitions`);
await p.waitForSelector(".defs-current");
await p.waitForTimeout(3000);
if (!AFTER_ONLY) {
await shot(p, "definitions-before");
// A rule many plants debate: are minor stops an Availability loss or a Performance loss?
await p.getByRole("radio", { name: "How a state counts" }).click();
await p.locator(".kselect", { hasText: "State" }).locator(".kselect-trigger").click();
await p.getByRole("option", { name: "Minor stop" }).click();
await p.locator(".kselect", { hasText: "Counts as" }).locator(".kselect-trigger").click();
await p.getByRole("option", { name: "Run time" }).click();
await p.getByText("An earlier hour").click();
await p.locator("input[type=text]").fill("Minor stops count as run time: they are a Performance loss, not Availability (OEE review)");
await p.getByRole("button", { name: "Add definition" }).click();
await p.waitForSelector(".ok");
}
await p.waitForTimeout(3500);
await p.evaluate(() => window.scrollTo(0, 0));
await p.waitForTimeout(300);
await shot(p, "definitions-after");
}

// 6. Laptop width
const l = await page(1366, 768);
await l.goto(`${DASH}/#/oee`);
await l.waitForSelector(".report-hero");
await l.waitForTimeout(3000);
await shot(l, "laptop-oee");

await browser.close();
if (errors.length) { console.error("console errors:\n" + errors.join("\n")); process.exit(1); }
console.log(`saved to ${OUT}`);
