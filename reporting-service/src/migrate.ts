// Applies db/migrations/*.sql in order, then loads master data from the contract's asset register.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { connect, type Sql, ensureDatabase } from "./db";
import { CONTRACT_DIR } from "./contract";

const MIGRATIONS = join(import.meta.dir, "../db/migrations");

// On a fresh volume the database image runs its init scripts on a temporary server and then
// restarts, so "healthy" can come and go once. Wait until a real connection works.
async function waitForDb(sql: Sql) {
  for (let i = 0; ; i++) {
    try { await sql`select 1`; return; } catch (e) {
      if (i >= 60) throw e;
      if (i % 5 === 0) console.log(`waiting for the database (${(e as Error).message})`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

export async function migrate(sql: Sql) {
  await waitForDb(sql);
  await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
  const done = new Set((await sql<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
  const applied: string[] = [];
  for (const f of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(f)) continue;
    const text = await Bun.file(join(MIGRATIONS, f)).text();
    // A migration is one transaction, so a failed one leaves nothing behind and can run again.
    // On a fresh database, TimescaleDB's background jobs (registered by an earlier migration in
    // the same start) can touch what a later one drops: "tuple concurrently deleted" (XX000), or
    // a deadlock (40P01). Seen on a fresh install with 014; it passed on the next try.
    for (let i = 1; ; i++) {
      try {
        await sql.begin(async (tx) => {
          await tx.unsafe(text);
          await tx`insert into schema_migrations (name) values (${f})`;
        });
        break;
      } catch (e) {
        const { code, message } = e as { code?: string; message?: string };
        const transient = code === "40P01" || (code === "XX000" && /concurrently/.test(message ?? ""));
        if (!transient || i >= 5) throw e;
        console.log(`${f}: ${message}, again in ${i} s`);
        await Bun.sleep(i * 1000);
      }
    }
    console.log(`migrated ${f}`);
    applied.push(f);
  }
  await loadAssets(sql);
  await loadReasons(sql);
  // 006/008 recreated the hourly rollup with the supply dimension: rebuild it once from raw events.
  if ((applied.includes("006_power.sql") || applied.includes("008_stop_reasons.sql")) && done.size > 0) {
    const [{ n }] = await sql`select rebuild_rollups() n`;
    console.log(`rebuilt lamp_hourly: ${n} rows`);
  }
  // 010 (rework) and 014 (integer ids) recreated the part count aggregate: fill it from raw counts.
  if ((applied.includes("010_rework_and_targets.sql") || applied.includes("014_integer_ids.sql")) && done.size > 0) {
    // The aggregate's policy may start a refresh of recent hours at the same time: wait for it.
    for (let i = 0; ; i++) {
      try {
        await sql`call refresh_continuous_aggregate('part_count_hourly', null, date_bin('1 hour', now(), '2000-01-01') + interval '1 hour')`;
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== "55P03" || i >= 60) throw e;
        await Bun.sleep(5000);
      }
    }
    console.log("refreshed part_count_hourly");
  }
}

type Assets = {
  site: string; timezone: string; day_start: string; shifts: number;
  feeders?: { code: string; name: string; parent: string | null }[];
  products: { code: string; name: string }[];
  machines: { code: string; name: string; site: string; area: string; line: string; feeder?: string;
              products: { product: string; nominal_cycle_s: number }[] }[];
};

// Idempotent: inserts what is missing, never rewrites existing rows.
export async function loadAssets(sql: Sql, file = process.env.ASSETS ?? join(CONTRACT_DIR, `assets/plant-${process.env.SITE ?? "sg01"}.json`)) {
  const a: Assets = await Bun.file(file).json();
  await sql.begin(async (tx) => {
    await tx`insert into plant (id, code, timezone, day_start, shift_hours)
             values (1, ${a.site}, ${a.timezone}, ${a.day_start}::interval, ${24 / a.shifts})
             on conflict (id) do nothing`;
    // Only rows that are missing: an insert that hits a conflict still takes a number from the
    // id sequence (smallint until migration 014, at most 32,767), so "on conflict do nothing" on every start used them up.
    await tx`insert into product (code, name) select * from jsonb_to_recordset(${tx.json(a.products)}::jsonb) as x(code text, name text)
             where not exists (select 1 from product p where p.code = x.code)`;
    const lines = [...new Map(a.machines.map((m) => [`${m.area}/${m.line}`, { area: m.area, line: m.line }])).values()];
    await tx`insert into area (plant_id, code) select distinct 1, area from jsonb_to_recordset(${tx.json(lines)}::jsonb) as x(area text)
             where not exists (select 1 from area a where a.plant_id = 1 and a.code = x.area)`;
    await tx`insert into line (area_id, code)
             select a.id, x.line from jsonb_to_recordset(${tx.json(lines)}::jsonb) as x(area text, line text)
             join area a on a.code = x.area
             where not exists (select 1 from line l where l.area_id = a.id and l.code = x.line)`;
    const ms = a.machines.map((m) => ({ code: m.code, name: m.name, area: m.area, line: m.line }));
    await tx`insert into machine (line_id, code, name)
             select l.id, x.code, x.name from jsonb_to_recordset(${tx.json(ms)}::jsonb) as x(code text, name text, area text, line text)
             join area a on a.code = x.area join line l on l.area_id = a.id and l.code = x.line
             where not exists (select 1 from machine m where m.code = x.code)
             order by x.code`;
    // Power distribution: parents first, so each feeder can point at its parent.
    const feeders = a.feeders ?? [];
    for (const f of [...feeders].sort((x, y) => (x.parent ? 1 : 0) - (y.parent ? 1 : 0)))
      await tx`insert into feeder (code, name, parent_id)
               select ${f.code}, ${f.name}, (select id from feeder where code = ${f.parent})
               where not exists (select 1 from feeder where code = ${f.code})`;
    const fm = a.machines.filter((m) => m.feeder).map((m) => ({ code: m.code, feeder: m.feeder }));
    await tx`update machine m set feeder_id = f.id
             from jsonb_to_recordset(${tx.json(fm)}::jsonb) as x(code text, feeder text)
             join feeder f on f.code = x.feeder
             where m.code = x.code and m.feeder_id is null`;
    // The asset register's nominal cycle is the engineering spec; we use it as the ideal cycle.
    const mp = a.machines.flatMap((m) => m.products.map((p) => ({ machine: m.code, product: p.product, cycle: p.nominal_cycle_s })));
    await tx`insert into machine_product (machine_id, product_id, ideal_cycle_s)
             select m.id, p.id, x.cycle from jsonb_to_recordset(${tx.json(mp)}::jsonb) as x(machine text, product text, cycle numeric)
             join machine m on m.code = x.machine join product p on p.code = x.product
             on conflict do nothing`;
    await tx`select fill_calendar('2024-01-01', now() + interval '2 years')`;
  });
}

// Reason catalogue and the ISO 14224 code lists it refers to. Insert-only, like the assets.
export async function loadReasons(sql: Sql, file = join(CONTRACT_DIR, "reasons/catalogue.json")) {
  type C = { iso14224: Record<"failure_modes" | "failure_mechanisms" | "failure_causes", { code: string; name: string }[]>;
             reasons: { code: string; name: string; element: string; failure: boolean; mode?: string; mechanism?: string }[] };
  const c: C = await Bun.file(file).json();
  await sql.begin(async (tx) => {
    for (const [table, list] of [["iso14224_failure_mode", c.iso14224.failure_modes],
                                 ["iso14224_failure_mechanism", c.iso14224.failure_mechanisms],
                                 ["iso14224_failure_cause", c.iso14224.failure_causes]] as const)
      await tx`insert into ${tx(table)} (code, name) select * from jsonb_to_recordset(${tx.json(list)}::jsonb) as x(code text, name text)
               on conflict (code) do nothing`;
    await tx`insert into reason_code (code, name, iso22400_element, is_failure, default_mode, default_mechanism)
             select code, name, element, failure, mode, mechanism
             from jsonb_to_recordset(${tx.json(c.reasons)}::jsonb) as x(code text, name text, element text, failure boolean, mode text, mechanism text)
             where not exists (select 1 from reason_code r where r.code = x.code)`;   // no sequence numbers used up (loadAssets)
  });
}

if (import.meta.main) {
  await ensureDatabase();
  const sql = connect();
  await migrate(sql);
  await sql.end();
}
