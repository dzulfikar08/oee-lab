// A synthetic plant for the scale test (tools/scale-test.sh): N machines in areas of 500
// (10 lines of 50), one main panel per area. Not committed: generated when needed.
//   bun tools/gen-load-plant.ts 5000 [site=ld01]
const N = Number(process.argv[2] ?? 5000);
const site = process.argv[3] ?? "ld01";
const L = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const machines = [];
const feeders: { code: string; name: string; parent: string | null }[] = [{ code: "UTIL-IN", name: "Utility incomer", parent: null }];
for (let i = 0; i < N; i++) {
  const a = Math.floor(i / 500), k = i % 500;
  const prefix = `L${L[a % 26]}${a >= 26 ? L[Math.floor(a / 26) - 1] : ""}`;
  const area = `area-${prefix.toLowerCase()}`;
  if (k === 0) feeders.push({ code: `MDP-${prefix}`, name: `Main panel ${prefix}`, parent: "UTIL-IN" });
  machines.push({
    code: `${prefix}-${String(k + 1).padStart(3, "0")}`, name: `Machine ${prefix} ${k + 1}`, site, area,
    line: `${prefix.toLowerCase()}-l${Math.floor(k / 50) + 1}`, feeder: `MDP-${prefix}`,
    products: [{ product: "P-101", nominal_cycle_s: 20 }, { product: "P-102", nominal_cycle_s: 24 }],
  });
}
const products = [{ code: "P-101", name: "Shell, small" }, { code: "P-102", name: "Shell, medium" }];
await Bun.write(new URL(`../assets/plant-${site}.json`, import.meta.url),
  JSON.stringify({ site, timezone: "UTC", day_start: "06:00", shifts: 3, feeders, products, machines }) + "\n");
console.log(`${site}: ${machines.length} machines, ${feeders.length - 1} areas`);
