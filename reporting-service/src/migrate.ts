// Applies db/migrations/*.sql in order, then loads master data from the contract's asset register.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { connect, type Sql } from "./db";
import { CONTRACT_DIR } from "./contract";

const MIGRATIONS = join(import.meta.dir, "../db/migrations");

export async function migrate(sql: Sql) {
  await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
  const done = new Set((await sql<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
  for (const f of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(f)) continue;
    const text = await Bun.file(join(MIGRATIONS, f)).text();
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into schema_migrations (name) values (${f})`;
    });
    console.log(`migrated ${f}`);
  }
  await loadAssets(sql);
}

type Assets = {
  site: string; timezone: string; day_start: string; shifts: number;
  products: { code: string; name: string }[];
  machines: { code: string; name: string; site: string; area: string; line: string;
              products: { product: string; nominal_cycle_s: number }[] }[];
};

// Idempotent: inserts what is missing, never rewrites existing rows.
export async function loadAssets(sql: Sql, file = join(CONTRACT_DIR, "assets/plant-sg01.json")) {
  const a: Assets = await Bun.file(file).json();
  await sql.begin(async (tx) => {
    await tx`insert into plant (id, code, timezone, day_start, shift_hours)
             values (1, ${a.site}, ${a.timezone}, ${a.day_start}::interval, ${24 / a.shifts})
             on conflict (id) do nothing`;
    await tx`insert into product (code, name) select * from jsonb_to_recordset(${tx.json(a.products)}::jsonb) as x(code text, name text)
             on conflict (code) do nothing`;
    const lines = [...new Map(a.machines.map((m) => [`${m.area}/${m.line}`, { area: m.area, line: m.line }])).values()];
    await tx`insert into area (plant_id, code) select distinct 1, area from jsonb_to_recordset(${tx.json(lines)}::jsonb) as x(area text)
             on conflict do nothing`;
    await tx`insert into line (area_id, code)
             select a.id, x.line from jsonb_to_recordset(${tx.json(lines)}::jsonb) as x(area text, line text)
             join area a on a.code = x.area on conflict do nothing`;
    const ms = a.machines.map((m) => ({ code: m.code, name: m.name, area: m.area, line: m.line }));
    await tx`insert into machine (line_id, code, name)
             select l.id, x.code, x.name from jsonb_to_recordset(${tx.json(ms)}::jsonb) as x(code text, name text, area text, line text)
             join area a on a.code = x.area join line l on l.area_id = a.id and l.code = x.line
             order by x.code
             on conflict (code) do nothing`;
    // The asset register's nominal cycle is the engineering spec; we use it as the ideal cycle.
    const mp = a.machines.flatMap((m) => m.products.map((p) => ({ machine: m.code, product: p.product, cycle: p.nominal_cycle_s })));
    await tx`insert into machine_product (machine_id, product_id, ideal_cycle_s)
             select m.id, p.id, x.cycle from jsonb_to_recordset(${tx.json(mp)}::jsonb) as x(machine text, product text, cycle numeric)
             join machine m on m.code = x.machine join product p on p.code = x.product
             on conflict do nothing`;
    await tx`select fill_calendar('2024-01-01', now() + interval '2 years')`;
  });
}

if (import.meta.main) {
  const sql = connect();
  await migrate(sql);
  await sql.end();
}
