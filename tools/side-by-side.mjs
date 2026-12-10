// Screenshot of the machine panel and the dashboard taken at the same moment, composed side
// by side. One machine is set to red on the panel right before the capture.
//   node tools/side-by-side.mjs out.png [machine=ASM-004]
import { chromium } from "playwright";
const OUT = process.argv[2] ?? "docs/screenshots/side-by-side.png";
const CODE = process.argv[3] ?? "ASM-004";
const DASH = process.env.DASH ?? "http://localhost:8080";
const MACH = process.env.MACH ?? "http://localhost:8081";
const b = await chromium.launch();
const open = async (url) => {
  const p = await b.newPage({ viewport: { width: 960, height: 1080 }, deviceScaleFactor: 2 });
  await p.goto(url);
  return p;
};
const [m, d] = await Promise.all([open(MACH), open(`${DASH}/#/floor`)]);
await d.waitForSelector(".tile[data-color]");
await m.waitForTimeout(3000);
await m.locator("button.m", { hasText: CODE }).click();
await m.getByRole("button", { name: "Red" }).click();
await d.waitForSelector(`.tile[data-code="${CODE}"][data-color="RED"]`);
const [a, c] = await Promise.all([m.screenshot(), d.screenshot()]);
const page = await b.newPage({ viewport: { width: 1926, height: 1080 }, deviceScaleFactor: 2 });
await page.setContent(`<body style="margin:0;display:flex;gap:6px;background:#0b0d0e">
  <img style="width:960px" src="data:image/png;base64,${a.toString("base64")}">
  <img style="width:960px" src="data:image/png;base64,${c.toString("base64")}"></body>`);
await page.waitForTimeout(300);
await page.screenshot({ path: OUT });
await b.close();
console.log(`saved ${OUT}`);
