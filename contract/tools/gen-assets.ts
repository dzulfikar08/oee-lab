// Generates contract/assets/plant-<site>.json, the asset register of each plant, read by both
// teams' apps. Deterministic: same output on every run.
//   sg01  Singapore, 200 machines (24 SMT machines on IPC-CFX)
//   mx01  Monterrey, 60 machines: a second plant in another timezone, with its own shift start
type Area = { area: string; feeder: string; prefix: string; label: string; lines: number; per: number;
              products: string[]; cycle: [number, number]; cfx?: boolean };
type Plant = { site: string; timezone: string; day_start: string; shifts: number; seed: number; areas: Area[] };

const plants: Plant[] = [
  { site: "sg01", timezone: "Asia/Singapore", day_start: "06:00", shifts: 3, seed: 42, areas: [
    { area: "moulding", feeder: "MDP-MLD", prefix: "IM", label: "Injection moulding", lines: 6, per: 8, products: ["P-101", "P-102", "P-103", "P-104"], cycle: [16, 28] },
    // SMT machines speak IPC-CFX (IPC-2591) instead of having a PLC the gateway polls: cfx is the
    // machine's CFX handle; the cfx-adapter maps its messages to the contract.
    { area: "smt", feeder: "MDP-SMT", prefix: "SMT", label: "SMT placement", lines: 4, per: 6, products: ["P-201", "P-202", "P-203"], cycle: [38, 64], cfx: true },
    { area: "assembly", feeder: "MDP-ASM", prefix: "ASM", label: "Assembly cell", lines: 6, per: 10, products: ["P-301", "P-302", "P-303", "P-304"], cycle: [24, 44] },
    { area: "test", feeder: "MDP-TST", prefix: "TST", label: "Test station", lines: 4, per: 8, products: ["P-301", "P-302", "P-303", "P-304"], cycle: [18, 34] },
    { area: "packing", feeder: "MDP-PKG", prefix: "PKG", label: "Packing", lines: 4, per: 9, products: ["P-401", "P-402"], cycle: [6, 12] },
  ] },
  { site: "mx01", timezone: "America/Monterrey", day_start: "07:00", shifts: 3, seed: 7, areas: [
    { area: "moulding", feeder: "MDP-MLD", prefix: "IM", label: "Injection moulding", lines: 3, per: 8, products: ["P-101", "P-102", "P-104"], cycle: [18, 30] },
    { area: "assembly", feeder: "MDP-ASM", prefix: "ASM", label: "Assembly cell", lines: 2, per: 10, products: ["P-302", "P-304"], cycle: [26, 46] },
    { area: "packing", feeder: "MDP-PKG", prefix: "PKG", label: "Packing", lines: 2, per: 8, products: ["P-401", "P-402"], cycle: [6, 12] },
  ] },
];

const names: Record<string, string> = {
  "P-101": "Shell, small", "P-102": "Shell, medium", "P-103": "Faceplate", "P-104": "Battery door",
  "P-201": "Main board A", "P-202": "Main board B", "P-203": "Charger board",
  "P-301": "Device, model S", "P-302": "Device, model M", "P-303": "Device, model L", "P-304": "Charger",
  "P-401": "Retail pack", "P-402": "Service pack",
};

for (const p of plants) {
  let s = p.seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const machines = [];
  for (const a of p.areas) {
    let n = 0;
    for (let l = 1; l <= a.lines; l++) {
      for (let i = 0; i < a.per; i++) {
        n++;
        const code = `${a.prefix}-${String(n).padStart(3, "0")}`;
        const base = a.cycle[0] + rnd() * (a.cycle[1] - a.cycle[0]);
        machines.push({
          code,
          name: `${a.label} ${n}`,
          site: p.site,
          area: a.area,
          line: `${a.prefix.toLowerCase()}-l${l}`,
          feeder: a.feeder,
          products: a.products.map((pr, k) => ({ product: pr, nominal_cycle_s: Math.round((base * (1 + k * 0.08)) * 10) / 10 })),
          ...(a.cfx ? { cfx: `${p.site}.${a.prefix.toLowerCase()}-l${l}.${code}` } : {}),
        });
      }
    }
  }
  // Products the plant makes, in catalogue order.
  const used = new Set(p.areas.flatMap((a) => a.products));
  const products = Object.entries(names).filter(([code]) => used.has(code)).map(([code, name]) => ({ code, name }));
  // Power distribution as the EMS measures it: the utility incomer feeds one main panel per area.
  const feeders = [
    { code: "UTIL-IN", name: "Utility incomer", parent: null },
    ...p.areas.map((a) => ({ code: a.feeder, name: `Main panel ${a.feeder.slice(4)} (${a.area})`, parent: "UTIL-IN" })),
  ];
  await Bun.write(new URL(`../assets/plant-${p.site}.json`, import.meta.url),
    JSON.stringify({ site: p.site, timezone: p.timezone, day_start: p.day_start, shifts: p.shifts, feeders, products, machines }, null, 1) + "\n");
  console.log(`${p.site}: ${machines.length} machines`);
}
