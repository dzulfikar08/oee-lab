import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { HTTPException } from "hono/http-exception";
import type { Sql } from "./db";
import type { LiveHub } from "./live";
import { stats } from "./stats";
import { checkLayout, defaultLayout } from "./layout";
import { clickhouseEnabled, clickhouseReport, pickSource } from "./clickhouse";
import type { SharedCache } from "./cache";

type Deps = { sql: Sql; hub: LiveHub; cache: SharedCache; lag: () => Promise<unknown>; onDefinitionsChanged: () => void; onLayoutChanged: (revision: number) => void };

const GRAINS = new Set(["hour", "shift", "day", "week", "all"]);
const MAX_SPAN_DAYS = 400;

const bad = (msg: string) => new HTTPException(400, { message: msg });
const time = (v: string | undefined, name: string) => {
  if (!v) throw bad(`${name} is required`);
  const d = new Date(v);
  if (Number.isNaN(+d)) throw bad(`${name} is not a date`);
  return d.toISOString();
};
const int = (v: string | undefined) => {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw bad(`not an id: ${v}`);
  return n;
};
const range = (q: (k: string) => string | undefined) => {
  const from = time(q("from"), "from");
  const to = time(q("to"), "to");
  const days = (Date.parse(to) - Date.parse(from)) / 864e5;
  if (days <= 0 || days > MAX_SPAN_DAYS) throw bad(`range must be between 0 and ${MAX_SPAN_DAYS} days`);
  return { from, to };
};

export function api({ sql, hub, cache, lag, onDefinitionsChanged, onLayoutChanged }: Deps) {
  // A read-only report answered from the shared cache (cache.ts), keyed by path and parameters.
  const shared = async (c: Context, compute: () => Promise<unknown>) => {
    const u = new URL(c.req.url);
    u.searchParams.sort();
    const r = await cache.get(u.pathname + "?" + u.searchParams, compute);
    return c.body(r.body, 200, { "content-type": "application/json; charset=utf-8", "x-cache": r.cache });
  };

  const app = new Hono().basePath("/api");
  app.use("*", cors());
  app.onError((e, c) => {
    if (e instanceof HTTPException) return c.json({ error: e.message }, e.status);
    console.error(e);
    return c.json({ error: "internal error" }, 500);
  });

  // archive: how far TimescaleDB is behind the floor screen (live.ts); the floor does not wait for it
  app.get("/health", (c) => c.json({ ok: true, version: process.env.OEE_VERSION ?? "dev", archive: hub.archiveLag() }));

  // Everything the dashboard needs to label IDs. Cached by the client for the session.
  app.get("/meta", async (c) => {
    const [plant] = await sql`select code, timezone, day_start::text, shift_hours from plant`;
    const [machines, colors, states, products, feeders, supplies, reasons, modes, mechanisms, causes] = await Promise.all([
      sql`select m.id, m.code, m.name, l.id line_id, l.code line, a.code area, m.feeder_id
          from machine m join line l on l.id = m.line_id join area a on a.id = l.area_id order by m.id`,
      sql`select id, code, hex from lamp_color order by id`,
      sql`select id, code, name from machine_state order by id`,
      sql`select id, code, name from product order by code`,
      sql`select id, code, name, parent_id from feeder order by id`,
      sql`select id, code, name, energized from supply_status order by id`,
      sql`select id, code, name, iso22400_element, is_failure, default_mode, default_mechanism from reason_code order by id`,
      sql`select code, name from iso14224_failure_mode order by code`,
      sql`select code, name from iso14224_failure_mechanism order by code`,
      sql`select code, name from iso14224_failure_cause order by code`,
    ]);
    const [{ stale }] = await sql`select extract(epoch from ems_stale_after)::int stale from plant`;
    return c.json({ plant: { ...plant, ems_stale_after_s: stale }, machines, colors, states, products, feeders, supplies, reasons, iso14224: { modes, mechanisms, causes } });
  });

  // One plant at a glance, for the all-plants overview: OEE of the production day and the shift
  // so far (each in this plant's calendar), and the machines by what their lamp means now.
  // The OEE figures come from the shared cache (they change with rollups); the machines by
  // lamp are counted from the live board on every request.
  app.get("/summary", async (c) => {
    const { body } = await cache.get("/summary", async () => {
      const [p] = await sql`select code, timezone, target_oee::float8 target_oee from plant`;
      const [cal] = await sql`select production_date::text, shift_no, shift_start, day_start
                              from calendar_hour where hour = date_bin('1 hour', now(), '2000-01-01')`;
      const kpi = async (from: Date) => {
        const [r] = await sql`select availability, performance, quality, oee, good, reject + rework as not_good
                              from oee_report('all', ${from}::timestamptz, now(), null, 'plant', null)`;
        return r ?? null;
      };
      const [day, shift, classes, [{ machines }]] = await Promise.all([
        kpi(cal.day_start),
        kpi(cal.shift_start),
        sql<{ color_id: number; time_class: string }[]>`select color_id, time_class from segment_class_asof(null)
                                                           where supply_id = 1 and valid_to = 'infinity'`,
        sql`select count(*)::int machines from machine`,
      ]);
      return { plant: p, calendar: cal, day, shift, machines, classes };
    });
    const { classes, ...s } = JSON.parse(body) as { classes: { color_id: number; time_class: string }[] };
    const cls = new Map(classes.map((r) => [r.color_id, r.time_class]));
    const now: Record<string, number> = { running: 0, unplanned_stop: 0, planned_stop: 0, unknown: 0 };
    for (const st of hub.states.values()) now[cls.get(st.color_id) ?? "unknown"]++;
    return c.json({ ...s, now, at: new Date().toISOString() });
  });

  app.get("/calendar/now", async (c) => {
    const [r] = await sql`select hour, production_date::text, shift_no, shift_start, day_start, week_start
                          from calendar_hour where hour = date_bin('1 hour', now(), '2000-01-01')`;
    return c.json({ ...r, now: new Date().toISOString() });
  });

  app.get("/live", (c) =>
    c.json({
      states: [...hub.states.values()],
      power: [...hub.power.values()],
      reasons: [...hub.reasons.values()],
      counts: { shift_start: hub.shift.start, shift_end: hub.shift.end, items: [...hub.counts.values()] },
    }),
  );

  // Server-sent events: snapshot first, then lamp changes, rollup and definition notices.
  app.get("/stream", (c) =>
    streamSSE(c, async (stream) => {
      const queue: { event: string; data: string }[] = [];
      let wake: (() => void) | null = null;
      const unsubscribe = hub.subscribe((event, data) => {
        queue.push({ event, data: JSON.stringify(data) });
        wake?.();
      });
      stream.onAbort(() => {
        unsubscribe();
        wake?.();
      });
      await stream.writeSSE({ event: "snapshot", data: JSON.stringify([...hub.states.values()]) });
      await stream.writeSSE({ event: "power-snapshot", data: JSON.stringify([...hub.power.values()]) });
      await stream.writeSSE({ event: "reason-snapshot", data: JSON.stringify([...hub.reasons.values()]) });
      await stream.writeSSE({ event: "counts-snapshot", data: JSON.stringify({ shift_start: hub.shift.start, shift_end: hub.shift.end, items: [...hub.counts.values()] }) });
      while (!stream.aborted) {
        if (!queue.length) {
          await Promise.race([new Promise<void>((r) => (wake = r)), stream.sleep(15_000)]);
          wake = null;
          if (!queue.length && !stream.aborted) await stream.write(": keep-alive\n\n");
        }
        while (queue.length) await stream.writeSSE(queue.shift()!);
      }
      unsubscribe();
    }),
  );

  app.get("/report", (c) =>
    shared(c, async () => {
      const q = (k: string) => c.req.query(k);
      const grain = q("grain") ?? "shift";
      if (!GRAINS.has(grain)) throw bad("grain must be hour, shift, day, week or all");
      const { from, to } = range(q);
      const by = q("by") === "machine" ? "machine" : "plant";
      const machine = int(q("machine"));
      const version = int(q("version"));
      // source: postgres (hourly rollups), clickhouse (raw events), or auto by range
      const asked = q("source") ?? "auto";
      if (!["auto", "postgres", "clickhouse"].includes(asked)) throw bad("source must be auto, postgres or clickhouse");
      if (asked === "clickhouse" && !clickhouseEnabled) throw bad("ClickHouse is not configured (CLICKHOUSE_URL)");
      let source = asked === "auto" ? pickSource((Date.parse(to) - Date.parse(from)) / 864e5, by, machine) : asked;
      const t0 = performance.now();
      const pg = () => sql`
      select bucket, machine_id, run_s, unplanned_s, planned_stop_s, ideal_s, good, reject, rework,
             availability, performance, quality, oee
      from oee_report(${grain}, ${from}::timestamptz, ${to}::timestamptz, ${machine}::int, ${by}, ${version}::bigint)`;
      let rows: readonly unknown[];
      if (source === "clickhouse") {
        try {
          rows = await clickhouseReport({ grain, from, to, by, machine, version });
        } catch (e) {
          if (asked === "clickhouse") throw e;
          console.error((e as Error).message, "- falling back to PostgreSQL");
          source = "postgres";
          rows = await pg();
        }
      } else rows = await pg();
      const [{ v }] = await sql`select coalesce(${version}::bigint, current_definition_version()) v`;
      return { grain, from, to, by, version: v, source, ms: +(performance.now() - t0).toFixed(1), rows };
    }),
  );

  // Downtime Pareto: lost time by state, and the machines that lost the most.
  app.get("/losses", (c) =>
    shared(c, async () => {
      const q = (k: string) => c.req.query(k);
      const { from, to } = range(q);
      const machine = int(q("machine"));
      const version = int(q("version"));
      const [byState, byMachine, bySupply, byReason, byMechanism] = await Promise.all([
        sql`select state_id, time_class, seconds, entries
          from loss_by_state(${from}::timestamptz, ${to}::timestamptz, ${machine}::int, ${version}::bigint)`,
        sql`select lh.machine_id, sum(lh.seconds) seconds
          from lamp_hourly lh
          join segment_class_asof(${version}::bigint) d
            on d.color_id = lh.color_id and d.supply_id = lh.supply_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
          where lh.hour >= ${from}::timestamptz and lh.hour < ${to}::timestamptz and d.time_class = 'unplanned_stop'
          group by 1 order by 2 desc limit 12`,
        sql`select supply_id, seconds from supply_coverage(${from}::timestamptz, ${to}::timestamptz, ${machine}::int)`,
        sql`select reason_id, time_class, seconds, entries
          from loss_by_reason(${from}::timestamptz, ${to}::timestamptz, ${machine}::int, ${version}::bigint)`,
        sql`select failure_mechanism mechanism, count(*)::int events, sum(duration_s) seconds
          from failure_events(${from}::timestamptz, ${to}::timestamptz, ${machine}::int)
          group by 1 order by 3 desc`,
      ]);
      return { from, to, byState, byMachine, bySupply, byReason, byMechanism };
    }),
  );

  app.get("/timeline", (c) =>
    shared(c, async () => {
      const q = (k: string) => c.req.query(k);
      const { from, to } = range(q);
      if ((Date.parse(to) - Date.parse(from)) / 864e5 > 8) throw bad("timeline range is limited to 8 days");
      const line = int(q("line"));
      const ids = (q("machines") ?? "")
        .split(",")
        .filter(Boolean)
        .map((x) => int(x)!);
      const machines = line !== null ? (await sql`select id from machine where line_id = ${line} order by code`).map((r) => r.id as number) : ids;
      if (!machines.length || machines.length > 60) throw bad("give a line or 1-60 machines");
      const version = int(q("version"));
      const rows = await sql`
      select machine_id, s, e, color_id, supply_id, reason_id, state_id, time_class
      from state_timeline(${from}::timestamptz, ${to}::timestamptz, ${machines}::int[], ${version}::bigint)`;
      // Segments end at now (state_timeline): so does the chart.
      return { from, to: new Date(Math.min(Date.parse(to), Date.now())).toISOString(), machines, rows };
    }),
  );

  // Count board: per machine, how much planned production time the shift has had so far and the
  // ideal cycle of the product it is making now, so the target to date can be worked out. The
  // counts themselves come live over the stream.
  app.get("/countboard", (c) =>
    shared(c, async () => {
      const [cal] = await sql`select shift_start, shift_start + interval '8 hours' shift_end, shift_no, production_date::text
                            from calendar_hour where hour = date_bin('1 hour', now(), '2000-01-01')`;
      const [{ target }] = await sql`select target_oee::float8 target from plant`;
      const rows = await sql`
      select m.id machine_id, coalesce(r.run_s, 0) run_s, coalesce(r.run_s + r.unplanned_s, 0) planned_s,
             coalesce(mp.ideal_cycle_s, dflt.ideal_cycle_s)::float8 ideal_cycle_s
      from machine m
      left join oee_report('all', ${cal.shift_start}::timestamptz, ${cal.shift_end}::timestamptz, null, 'machine') r on r.machine_id = m.id
      left join lateral (select product_id from lamp_event e where e.machine_id = m.id and e.product_id is not null
                         order by ts desc limit 1) cur on true
      left join machine_product mp on mp.machine_id = m.id and mp.product_id = cur.product_id
      left join lateral (select min(ideal_cycle_s) ideal_cycle_s from machine_product x where x.machine_id = m.id) dflt on true
      order by m.id`;
      return { ...cal, target_oee: target, machines: rows };
    }),
  );

  // Failure event log in ISO 14224 terms, for reliability analysis and predictive maintenance.
  app.get("/failures", async (c) => {
    const q = (k: string) => c.req.query(k);
    const { from, to } = range(q);
    const rows = await sql`
      select m.code machine, a.code area, l.code line, to_json(f.stop_ts)#>>'{}' stop_start, to_json(f.stop_end)#>>'{}' stop_end,
             round(f.duration_s)::int duration_s, rc.code reason, rc.name reason_name,
             f.failure_mode, f.failure_mechanism, f.failure_cause, f.item, f.note
      from failure_events(${from}::timestamptz, ${to}::timestamptz, ${int(q("machine"))}::int) f
      join machine m on m.id = f.machine_id join line l on l.id = m.line_id join area a on a.id = l.area_id
      join reason_code rc on rc.id = f.reason_id
      order by f.stop_ts`;
    if (q("format") !== "csv") return c.json({ from, to, rows });
    const cols = ["machine", "area", "line", "stop_start", "stop_end", "duration_s", "reason", "reason_name", "failure_mode", "failure_mechanism", "failure_cause", "item", "note"];
    const esc = (v: unknown) => (v === null || v === undefined ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v));
    const body = [cols.join(","), ...rows.map((r: any) => cols.map((k) => esc(r[k])).join(","))].join("\n") + "\n";
    return c.body(body, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="failures-${from.slice(0, 10)}-${to.slice(0, 10)}.csv"` });
  });

  app.get("/definitions", async (c) => {
    const [colorMap, stateRules, current, supplyMap, currentSupply] = await Promise.all([
      sql`select version, color_id, state_id, valid_from, recorded_at, recorded_by, reason from color_state_map order by version`,
      sql`select version, state_id, time_class, valid_from, recorded_at, recorded_by, reason from state_oee_rule order by version`,
      sql`select color_id, state_id, time_class from segment_class_asof(null)
          where supply_id = 1 and now() >= valid_from and now() < valid_to`,
      sql`select version, supply_id, state_id, valid_from, recorded_at, recorded_by, reason from supply_state_map order by version`,
      sql`select distinct supply_id, state_id, time_class from segment_class_asof(null)
          where supply_id >= 3 and now() >= valid_from and now() < valid_to`,
    ]);
    const [{ v }] = await sql`select current_definition_version() v`;
    return c.json({ version: v, colorMap, stateRules, current, supplyMap, currentSupply });
  });

  const validFrom = (v: unknown) => {
    const d = new Date(String(v));
    if (Number.isNaN(+d)) throw bad("valid_from is not a date");
    if (d.getTime() % 3_600_000 !== 0) throw bad("valid_from must be on the hour");
    return d.toISOString();
  };
  const text = (v: unknown, name: string) => {
    if (typeof v !== "string" || !v.trim() || v.length > 300) throw bad(`${name} is required (max 300 characters)`);
    return v.trim();
  };

  app.post("/definitions/color-map", async (c) => {
    const b = await c.req.json<{ color_id: number; state_id: number; valid_from: string; reason: string; recorded_by?: string }>();
    const [row] = await sql`
      insert into color_state_map (color_id, state_id, valid_from, recorded_by, reason)
      values (${int(String(b.color_id))}, ${int(String(b.state_id))}, ${validFrom(b.valid_from)}::timestamptz,
              ${text(b.recorded_by ?? "dashboard", "recorded_by")}, ${text(b.reason, "reason")})
      returning *`;
    onDefinitionsChanged();
    return c.json(row, 201);
  });

  app.post("/definitions/supply-map", async (c) => {
    const b = await c.req.json<{ supply_id: number; state_id: number; valid_from: string; reason: string; recorded_by?: string }>();
    if (![3, 4, 5, 6].includes(Number(b.supply_id))) throw bad("supply_id must be a power-loss status (3-6)");
    const [row] = await sql`
      insert into supply_state_map (supply_id, state_id, valid_from, recorded_by, reason)
      values (${int(String(b.supply_id))}, ${int(String(b.state_id))}, ${validFrom(b.valid_from)}::timestamptz,
              ${text(b.recorded_by ?? "dashboard", "recorded_by")}, ${text(b.reason, "reason")})
      returning *`;
    onDefinitionsChanged();
    return c.json(row, 201);
  });

  app.post("/definitions/state-rule", async (c) => {
    const b = await c.req.json<{ state_id: number; time_class: string; valid_from: string; reason: string; recorded_by?: string }>();
    if (!["running", "unplanned_stop", "planned_stop"].includes(b.time_class)) throw bad("time_class is not valid");
    const [row] = await sql`
      insert into state_oee_rule (state_id, time_class, valid_from, recorded_by, reason)
      values (${int(String(b.state_id))}, ${b.time_class}::time_class, ${validFrom(b.valid_from)}::timestamptz,
              ${text(b.recorded_by ?? "dashboard", "recorded_by")}, ${text(b.reason, "reason")})
      returning *`;
    onDefinitionsChanged();
    return c.json(row, 201);
  });

  // Floor layout: the latest saved revision, or a generated first layout (revision 0).
  app.get("/layout", async (c) => {
    const [row] = await sql`select revision, doc, note, created_by, created_at from floor_layout order by revision desc limit 1`;
    if (row) return c.json(row);
    return c.json({ revision: 0, doc: await defaultLayout(sql), note: "Generated from the asset register", created_by: "system", created_at: null });
  });

  app.get("/layout/revisions", async (c) => c.json(await sql`select revision, note, created_by, created_at from floor_layout order by revision desc limit 50`));

  app.post("/layout", async (c) => {
    const b = await c.req.json<{ doc: unknown; note?: string; created_by?: string; base?: number }>();
    const err = await checkLayout(sql, b.doc);
    if (err) throw bad(err);
    // Refuse to overwrite someone else's newer save.
    const [{ latest }] = await sql`select coalesce(max(revision), 0) latest from floor_layout`;
    if (typeof b.base === "number" && b.base !== latest) throw new HTTPException(409, { message: `the layout was saved by someone else (revision ${latest}); reload to see it` });
    const [row] = await sql`
      insert into floor_layout (doc, note, created_by)
      values (${sql.json(b.doc as never)}::jsonb, ${(b.note ?? "").slice(0, 300)}, ${text(b.created_by ?? "dashboard", "created_by")})
      returning revision, note, created_by, created_at`;
    onLayoutChanged(row.revision);
    return c.json(row, 201);
  });

  app.get("/ingest/stats", async (c) => {
    const { edgeToCommitMs, edgeToLiveMs, rollupMs, ...rest } = stats;
    return c.json({
      ...rest,
      edgeToLiveMs: { p50: edgeToLiveMs.pct(50), p95: edgeToLiveMs.pct(95), p99: edgeToLiveMs.pct(99), n: edgeToLiveMs.n },
      edgeToCommitMs: { p50: edgeToCommitMs.pct(50), p95: edgeToCommitMs.pct(95), p99: edgeToCommitMs.pct(99), n: edgeToCommitMs.n },
      archive: hub.archiveLag(),
      rollupMs: { p50: rollupMs.pct(50), p95: rollupMs.pct(95), max: rollupMs.pct(100), n: rollupMs.n },
      consumer: await lag().catch(() => null),
      sseClients: hub.clients,
      reportCache: { enabled: cache.enabled, hits: cache.hits, stale: cache.stale, misses: cache.misses, entries: cache.size },
    });
  });

  return app;
}
