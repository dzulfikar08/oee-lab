// Generates contract/assets/plant-sg01.json, the plant asset register both apps read.
// Deterministic: same output on every run.
let s = 42;
const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);

const areas = [
  { area: "moulding", feeder: "MDP-MLD", prefix: "IM", label: "Injection moulding", lines: 6, per: 8, products: ["P-101", "P-102", "P-103", "P-104"], cycle: [16, 28] },
  // SMT machines speak IPC-CFX (IPC-2591) instead of having a PLC the gateway polls: cfx is the
  // machine's CFX handle; the cfx-adapter maps its messages to the contract.
  { area: "smt", feeder: "MDP-SMT", prefix: "SMT", label: "SMT placement", lines: 4, per: 6, products: ["P-201", "P-202", "P-203"], cycle: [38, 64], cfx: true },
  { area: "assembly", feeder: "MDP-ASM", prefix: "ASM", label: "Assembly cell", lines: 6, per: 10, products: ["P-301", "P-302", "P-303", "P-304"], cycle: [24, 44] },
  { area: "test", feeder: "MDP-TST", prefix: "TST", label: "Test station", lines: 4, per: 8, products: ["P-301", "P-302", "P-303", "P-304"], cycle: [18, 34] },
  { area: "packing", feeder: "MDP-PKG", prefix: "PKG", label: "Packing", lines: 4, per: 9, products: ["P-401", "P-402"], cycle: [6, 12] },
];

const machines = [];
for (const a of areas) {
  let n = 0;
  for (let l = 1; l <= a.lines; l++) {
    for (let i = 0; i < a.per; i++) {
      n++;
      const code = `${a.prefix}-${String(n).padStart(3, "0")}`;
      const base = a.cycle[0] + rnd() * (a.cycle[1] - a.cycle[0]);
      machines.push({
        code,
        name: `${a.label} ${n}`,
        site: "sg01",
        area: a.area,
        line: `${a.prefix.toLowerCase()}-l${l}`,
        feeder: a.feeder,
        products: a.products.map((p, k) => ({ product: p, nominal_cycle_s: Math.round((base * (1 + k * 0.08)) * 10) / 10 })),
        ...(a.cfx ? { cfx: `sg01.${a.prefix.toLowerCase()}-l${l}.${code}` } : {}),
      });
    }
  }
}
const products = [
  ["P-101", "Shell, small"], ["P-102", "Shell, medium"], ["P-103", "Faceplate"], ["P-104", "Battery door"],
  ["P-201", "Main board A"], ["P-202", "Main board B"], ["P-203", "Charger board"],
  ["P-301", "Device, model S"], ["P-302", "Device, model M"], ["P-303", "Device, model L"], ["P-304", "Charger"],
  ["P-401", "Retail pack"], ["P-402", "Service pack"],
].map(([code, name]) => ({ code, name }));

// Power distribution as the EMS measures it: the utility incomer feeds one main panel per area.
const feeders = [
  { code: "UTIL-IN", name: "Utility incomer", parent: null },
  ...areas.map((a) => ({ code: a.feeder, name: `Main panel ${a.feeder.slice(4)} (${a.area})`, parent: "UTIL-IN" })),
];

await Bun.write(new URL("../assets/plant-sg01.json", import.meta.url),
  JSON.stringify({ site: "sg01", timezone: "Asia/Singapore", day_start: "06:00", shifts: 3, feeders, products, machines }, null, 1) + "\n");
console.log(`${machines.length} machines`);
