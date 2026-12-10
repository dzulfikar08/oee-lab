-- Master-data ids were smallint: at most 32,767 machines (and products, feeders, reasons, lines)
-- per plant database. Now integer. Not bigint: integer already allows 2.1 billion, and bigint
-- would add 4 bytes to every event row and index for nothing. Lamp colours, states, supply
-- states and shift numbers are fixed small sets and stay smallint.
--
-- TimescaleDB cannot change a column's type while a hypertable has compressed chunks. A
-- database with history must run tools/widen-ids.sh first (ingest stopped): it rebuilds the raw
-- hypertables chunk by chunk with integer ids. This migration then finds them done and only
-- changes the plain tables. A new database has no compressed chunks and does all of it here.

do $$
declare r record;
begin
  for r in
    select c.table_name, c.column_name
    from information_schema.columns c
    join timescaledb_information.hypertables h on h.hypertable_schema = c.table_schema and h.hypertable_name = c.table_name
    where c.table_schema = 'public' and c.data_type = 'smallint'
      and c.column_name in ('machine_id', 'product_id', 'feeder_id', 'reason_id')
      and exists (select 1 from timescaledb_information.chunks k
                  where k.hypertable_name = c.table_name and k.is_compressed)
  loop
    raise exception '%.% is smallint and the table has compressed chunks: run tools/widen-ids.sh for this plant first',
      r.table_name, r.column_name;
  end loop;
end $$;

set local check_function_bodies = off;

-- Views and the part count aggregate depend on these columns; dropped and created again below.
drop view if exists bi_oee_shift_machine, bi_oee_day_plant, ch_feeder_chain, ch_plant;
drop materialized view if exists part_count_hourly;

drop function if exists feeder_chain();
drop function if exists supply_segments(p_from timestamp with time zone, p_to timestamp with time zone);
drop function if exists supply_coverage(p_from timestamp with time zone, p_to timestamp with time zone, p_machine smallint);
drop function if exists machine_segments(p_from timestamp with time zone, p_to timestamp with time zone, p_machines smallint[], p_now timestamp with time zone);
drop function if exists lamp_intervals_hourly(p_from timestamp with time zone, p_to timestamp with time zone, p_machines smallint[], p_now timestamp with time zone);
drop function if exists rollup_lamp(p_from timestamp with time zone, p_to timestamp with time zone, p_machines smallint[], p_now timestamp with time zone);
drop function if exists state_timeline(p_from timestamp with time zone, p_to timestamp with time zone, p_machines smallint[], p_version bigint, p_now timestamp with time zone);
drop function if exists loss_by_state(p_from timestamp with time zone, p_to timestamp with time zone, p_machine smallint, p_version bigint);
drop function if exists loss_by_reason(p_from timestamp with time zone, p_to timestamp with time zone, p_machine smallint, p_version bigint);
drop function if exists failure_events(p_from timestamp with time zone, p_to timestamp with time zone, p_machine smallint);
drop function if exists oee_report(p_grain text, p_from timestamp with time zone, p_to timestamp with time zone, p_machine smallint, p_by text, p_version bigint);
drop function if exists oee_report_raw(p_grain text, p_from timestamp with time zone, p_to timestamp with time zone, p_machine smallint, p_by text, p_version bigint, p_now timestamp with time zone);

do $$
declare r record;
begin
  for r in
    select c.table_name, c.column_name
    from information_schema.columns c
    join information_schema.tables t using (table_schema, table_name)
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.data_type = 'smallint'
      and (c.table_name, c.column_name) in (
        ('plant', 'id'), ('area', 'id'), ('area', 'plant_id'), ('line', 'id'), ('line', 'area_id'),
        ('machine', 'id'), ('machine', 'line_id'), ('machine', 'feeder_id'), ('feeder', 'id'), ('feeder', 'parent_id'),
        ('product', 'id'), ('reason_code', 'id'), ('machine_product', 'machine_id'), ('machine_product', 'product_id'),
        ('rollup_dirty', 'machine_id'), ('lamp_event', 'machine_id'), ('lamp_event', 'product_id'),
        ('part_count', 'machine_id'), ('part_count', 'product_id'), ('lamp_hourly', 'machine_id'),
        ('lamp_hourly', 'reason_id'), ('power_event', 'feeder_id'), ('stop_reason', 'machine_id'),
        ('stop_reason', 'reason_id'))
  loop
    execute format('alter table %I alter column %I type integer', r.table_name, r.column_name);
  end loop;
end $$;

alter sequence area_id_seq as integer;
alter sequence line_id_seq as integer;
alter sequence machine_id_seq as integer;
alter sequence product_id_seq as integer;
alter sequence feeder_id_seq as integer;
alter sequence reason_code_id_seq as integer;

-- Filled from the raw counts after this migration (migrate.ts).
create materialized view part_count_hourly
with (timescaledb.continuous, timescaledb.materialized_only = true) as
select machine_id, product_id, time_bucket('1 hour', ts) as hour,
       sum(good)::bigint as good, sum(reject)::bigint as reject, sum(rework)::bigint as rework
from part_count
group by machine_id, product_id, time_bucket('1 hour', ts)
with no data;
select add_continuous_aggregate_policy('part_count_hourly',
  start_offset => interval '35 days', end_offset => interval '1 hour',
  schedule_interval => interval '5 minutes');

-- The functions that take or return these ids, as they stood after 013, with integer ids.
create function feeder_chain()
 RETURNS TABLE(leaf integer, member integer, depth integer)
 LANGUAGE sql
 STABLE
AS $function$
  with recursive c as (
    select id as leaf, id as member, 0 as depth, parent_id from feeder
    union all
    select c.leaf, f.id, c.depth + 1, f.parent_id from c join feeder f on f.id = c.parent_id
  )
  select leaf, member, depth from c
$function$;

create function supply_segments(p_from timestamp with time zone, p_to timestamp with time zone)
 RETURNS TABLE(feeder_id integer, s timestamp with time zone, e timestamp with time zone, supply_id smallint)
 LANGUAGE sql
 STABLE
AS $function$
  with stale as (select ems_stale_after as st from plant limit 1),
  ev as (
    select e.feeder_id, e.ts, e.seq, e.supply_id from power_event e
    where e.ts >= p_from - (select st from stale) and e.ts < p_to
  ),
  iv as (
    select feeder_id, supply_id, ts as s,
           least(coalesce(lead(ts) over w, p_to), ts + (select st from stale), p_to) as e
    from ev window w as (partition by feeder_id order by ts, seq)
  ),
  -- Heartbeats repeat the same state: merge runs into one interval.
  flagged as (
    select *, case when lag(e) over w = s and lag(supply_id) over w = supply_id then 0 else 1 end as brk
    from iv where e > s window w as (partition by feeder_id order by s)
  ),
  grouped as (select *, sum(brk) over (partition by feeder_id order by s) as grp from flagged),
  fiv as (
    select feeder_id, supply_id, greatest(min(s), p_from) as s, max(e) as e
    from grouped group by feeder_id, supply_id, grp having max(e) > p_from
  ),
  chain as (select * from feeder_chain()),
  pts as (
    select c.leaf, x.t from chain c join fiv on fiv.feeder_id = c.member
    cross join lateral (values (fiv.s), (fiv.e)) x(t)
    union select id, p_from from feeder
    union select id, p_to from feeder
  ),
  segs as (
    select leaf, t as s, lead(t) over (partition by leaf order by t) as e
    from (select distinct leaf, t from pts where t >= p_from and t <= p_to) z
  ),
  judged as (
    select g.leaf, g.s, g.e,
           (select fiv.supply_id from chain c join fiv on fiv.feeder_id = c.member and fiv.s <= g.s and fiv.e > g.s
            where c.leaf = g.leaf and fiv.supply_id <> 1 order by c.depth desc limit 1) as dead,
           (select count(*) from chain c join fiv on fiv.feeder_id = c.member and fiv.s <= g.s and fiv.e > g.s
            where c.leaf = g.leaf) as covered,
           (select count(*) from chain c where c.leaf = g.leaf) as members
    from segs g where g.e > g.s
  )
  select leaf, s, e, coalesce(dead, case when covered = members then 1 else 2 end)::smallint
  from judged
$function$;

create function supply_coverage(p_from timestamp with time zone, p_to timestamp with time zone, p_machine integer DEFAULT NULL::integer)
 RETURNS TABLE(supply_id smallint, seconds double precision)
 LANGUAGE sql
 STABLE
AS $function$
  select supply_id, sum(seconds) from lamp_hourly
  where hour >= p_from and hour < p_to and (p_machine is null or machine_id = p_machine)
  group by 1 order by 1
$function$;

create function machine_segments(p_from timestamp with time zone, p_to timestamp with time zone, p_machines integer[] DEFAULT NULL::integer[], p_now timestamp with time zone DEFAULT now())
 RETURNS TABLE(machine_id integer, s timestamp with time zone, e timestamp with time zone, color_id smallint, supply_id smallint, reason_id integer, is_entry boolean)
 LANGUAGE sql
 STABLE
AS $function$
  with ev as (
    select e.machine_id, e.ts, e.seq, e.color_id, e.ts as start_ts
    from lamp_event e
    where e.ts >= p_from and e.ts < p_to
      and (p_machines is null or e.machine_id = any (p_machines))
    union all
    select m.id, p_from, -1, s.color_id, s.ts
    from machine m
    cross join lateral (
      select e.color_id, e.ts from lamp_event e
      where e.machine_id = m.id and e.ts < p_from and e.ts >= p_from - interval '35 days'
      order by e.ts desc, e.seq desc limit 1) s
    where p_machines is null or m.id = any (p_machines)
  ),
  iv as (
    select machine_id, color_id, start_ts, ts as s,
           seq >= 0 and color_id is distinct from lag(color_id) over w as is_entry,
           coalesce(lead(ts) over w, least(p_to, p_now)) as e
    from ev
    window w as (partition by machine_id order by ts, seq)
  ),
  -- the newest reason entered for each stop that starts in (or carries into) the range
  -- A reason names its stop by stop_ts: it belongs to the latest lamp change at or before
  -- stop_ts + 5 s (panels and gateways do not share a clock to the millisecond). Done as one
  -- sorted pass: lamp changes and reasons in one time-ordered stream, and a running max of
  -- the lamp start (one indexed lookup per reason was 10x slower on six months of data).
  mix as (
    select machine_id, start_ts as t, 0 as ord, start_ts as lamp_start,
           null::timestamptz as entered, null::bigint as rseq, null::integer as reason_id
    from ev
    union all
    select r.machine_id, r.stop_ts + interval '5 seconds', 1, null, r.ts, r.seq, r.reason_id
    from stop_reason r
    where r.stop_ts >= p_from - interval '35 days' and r.stop_ts < p_to
      and (p_machines is null or r.machine_id = any (p_machines))
  ),
  matched as (
    select machine_id, reason_id, entered, rseq,
           max(lamp_start) over (partition by machine_id order by t, ord rows between unbounded preceding and current row) as start_ts
    from mix
  ),
  rs as (
    select distinct on (machine_id, start_ts) machine_id, start_ts, reason_id
    from matched
    where reason_id is not null and start_ts is not null
    order by machine_id, start_ts, entered desc, rseq desc
  ),
  sup as (select * from supply_segments(p_from, p_to))
  select iv.machine_id,
         greatest(iv.s, coalesce(u.s, iv.s)), least(iv.e, coalesce(u.e, iv.e)),
         iv.color_id, coalesce(u.supply_id, 2::smallint), coalesce(rs.reason_id, 0),
         (iv.is_entry and coalesce(u.s, iv.s) <= iv.s) or (u.s > iv.s and u.supply_id <> 1)
  from iv
  join machine m on m.id = iv.machine_id
  left join sup u on u.feeder_id = m.feeder_id and u.s < iv.e and u.e > iv.s
  left join rs on rs.machine_id = iv.machine_id and rs.start_ts = iv.start_ts
  where iv.e > iv.s
$function$;

create function lamp_intervals_hourly(p_from timestamp with time zone, p_to timestamp with time zone, p_machines integer[] DEFAULT NULL::integer[], p_now timestamp with time zone DEFAULT now())
 RETURNS TABLE(machine_id integer, hour timestamp with time zone, color_id smallint, supply_id smallint, reason_id integer, seconds double precision, entries integer)
 LANGUAGE sql
 STABLE
AS $function$
  select g.machine_id, h.hour, g.color_id, g.supply_id, g.reason_id,
         sum(extract(epoch from least(g.e, h.hour + interval '1 hour') - greatest(g.s, h.hour)))::double precision,
         (count(*) filter (where g.is_entry and g.s >= h.hour))::int
  from machine_segments(p_from, p_to, p_machines, p_now) g
  cross join lateral generate_series(date_bin('1 hour', g.s, '2000-01-01'),
                                     g.e - interval '1 microsecond', interval '1 hour') h(hour)
  where g.e > g.s
  group by 1, 2, 3, 4, 5
$function$;

create function rollup_lamp(p_from timestamp with time zone, p_to timestamp with time zone, p_machines integer[] DEFAULT NULL::integer[], p_now timestamp with time zone DEFAULT now())
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
declare n int;
begin
  delete from lamp_hourly
   where hour >= p_from and hour < p_to
     and (p_machines is null or machine_id = any (p_machines));
  insert into lamp_hourly (machine_id, hour, color_id, supply_id, reason_id, seconds, entries)
  select * from lamp_intervals_hourly(p_from, p_to, p_machines, p_now);
  get diagnostics n = row_count;
  return n;
end $function$;

create function state_timeline(p_from timestamp with time zone, p_to timestamp with time zone, p_machines integer[], p_version bigint DEFAULT NULL::bigint, p_now timestamp with time zone DEFAULT now())
 RETURNS TABLE(machine_id integer, s timestamp with time zone, e timestamp with time zone, color_id smallint, supply_id smallint, reason_id integer, state_id smallint, time_class time_class)
 LANGUAGE sql
 STABLE
AS $function$
  select g.machine_id, g.s, g.e, g.color_id, g.supply_id, g.reason_id, d.state_id, d.time_class
  from machine_segments(p_from, p_to, p_machines, p_now) g
  left join segment_class_asof(p_version) d
    on d.color_id = g.color_id and d.supply_id = g.supply_id and g.s >= d.valid_from and g.s < d.valid_to
  where g.e > g.s
  order by 1, 2
$function$;

create function loss_by_state(p_from timestamp with time zone, p_to timestamp with time zone, p_machine integer DEFAULT NULL::integer, p_version bigint DEFAULT NULL::bigint)
 RETURNS TABLE(state_id smallint, time_class time_class, seconds double precision, entries bigint)
 LANGUAGE sql
 STABLE
AS $function$
  select d.state_id, d.time_class, sum(lh.seconds), sum(lh.entries)::bigint
  from lamp_hourly lh
  join segment_class_asof(p_version) d
    on d.color_id = lh.color_id and d.supply_id = lh.supply_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
  where lh.hour >= p_from and lh.hour < p_to
    and (p_machine is null or lh.machine_id = p_machine)
  group by 1, 2
  order by 3 desc
$function$;

create function loss_by_reason(p_from timestamp with time zone, p_to timestamp with time zone, p_machine integer DEFAULT NULL::integer, p_version bigint DEFAULT NULL::bigint)
 RETURNS TABLE(reason_id integer, time_class time_class, seconds double precision, entries bigint)
 LANGUAGE sql
 STABLE
AS $function$
  select lh.reason_id, d.time_class, sum(lh.seconds), sum(lh.entries)::bigint
  from lamp_hourly lh
  join segment_class_asof(p_version) d
    on d.color_id = lh.color_id and d.supply_id = lh.supply_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
  where lh.hour >= p_from and lh.hour < p_to
    and (p_machine is null or lh.machine_id = p_machine)
    and d.time_class <> 'running'
  group by 1, 2
  order by 3 desc
$function$;

create function failure_events(p_from timestamp with time zone, p_to timestamp with time zone, p_machine integer DEFAULT NULL::integer)
 RETURNS TABLE(machine_id integer, stop_ts timestamp with time zone, stop_end timestamp with time zone, duration_s double precision, reason_id integer, failure_mode text, failure_mechanism text, failure_cause text, item text, note text, entered_at timestamp with time zone)
 LANGUAGE sql
 STABLE
AS $function$
  with r as (
    select distinct on (sr.machine_id, x.start_ts) sr.*, x.start_ts
    from stop_reason sr
    cross join lateral (
      select e.ts as start_ts from lamp_event e
      where e.machine_id = sr.machine_id and e.ts <= sr.stop_ts + interval '5 seconds'
        and e.ts > sr.stop_ts - interval '35 days'
      order by e.ts desc, e.seq desc limit 1) x
    where sr.stop_ts >= p_from and sr.stop_ts < p_to and (p_machine is null or sr.machine_id = p_machine)
    order by sr.machine_id, x.start_ts, sr.ts desc, sr.seq desc
  )
  select r.machine_id, r.start_ts, nx.ts, extract(epoch from coalesce(nx.ts, now()) - r.start_ts),
         r.reason_id, r.failure_mode, r.failure_mechanism, r.failure_cause, r.item, r.note, r.ts
  from r
  join reason_code rc on rc.id = r.reason_id and rc.is_failure
  left join lateral (
    select e.ts from lamp_event e
    where e.machine_id = r.machine_id and e.ts > r.start_ts and e.ts < r.start_ts + interval '35 days'
    order by e.ts limit 1) nx on true
  order by r.start_ts
$function$;

create function oee_report(p_grain text, p_from timestamp with time zone, p_to timestamp with time zone, p_machine integer DEFAULT NULL::integer, p_by text DEFAULT 'plant'::text, p_version bigint DEFAULT NULL::bigint)
 RETURNS TABLE(bucket timestamp with time zone, machine_id integer, run_s double precision, unplanned_s double precision, planned_stop_s double precision, ideal_s double precision, good bigint, reject bigint, rework bigint, availability double precision, performance double precision, quality double precision, oee double precision)
 LANGUAGE sql
 STABLE
AS $function$
  with cal as (
    select c.hour,
           case p_grain when 'hour' then c.hour when 'shift' then c.shift_start
                        when 'day' then c.day_start when 'week' then c.week_start else p_from end as b
    from calendar_hour c
    where c.hour >= p_from and c.hour < p_to
  ),
  d as (select * from segment_class_asof(p_version)),
  lh as (
    select l.hour, case when p_by = 'machine' then l.machine_id end as m, l.color_id, l.supply_id, sum(l.seconds) as s
    from lamp_hourly l
    where l.hour >= p_from and l.hour < p_to
      and (p_machine is null or l.machine_id = p_machine)
    group by 1, 2, 3, 4
  ),
  t as (
    select cal.b, lh.m,
           sum(lh.s) filter (where d.time_class = 'running') as run_s,
           sum(lh.s) filter (where d.time_class = 'unplanned_stop') as unplanned_s,
           sum(lh.s) filter (where d.time_class = 'planned_stop') as planned_stop_s
    from lh
    join cal on cal.hour = lh.hour
    join d on d.color_id = lh.color_id and d.supply_id = lh.supply_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
    group by 1, 2
  ),
  pc as (
    select p.hour, case when p_by = 'machine' then p.machine_id end as m,
           sum((p.good + p.reject + p.rework) * mp.ideal_cycle_s)::double precision as ideal_s,
           sum(p.good)::bigint as good, sum(p.reject)::bigint as reject, sum(p.rework)::bigint as rework
    from part_count_hourly p
    join machine_product mp on mp.machine_id = p.machine_id and mp.product_id = p.product_id
    where p.hour >= p_from and p.hour < p_to
      and (p_machine is null or p.machine_id = p_machine)
    group by 1, 2
  ),
  c as (
    select cal.b, pc.m, sum(pc.ideal_s) as ideal_s, sum(pc.good)::bigint as good,
           sum(pc.reject)::bigint as reject, sum(pc.rework)::bigint as rework
    from pc join cal on cal.hour = pc.hour
    group by 1, 2
  )
  -- Scrap and rework are both "not good first time" for the formula (quality = GQ / PQ).
  select coalesce(t.b, c.b), coalesce(t.m, c.m),
         coalesce(t.run_s, 0), coalesce(t.unplanned_s, 0), coalesce(t.planned_stop_s, 0),
         coalesce(c.ideal_s, 0), coalesce(c.good, 0), coalesce(c.reject, 0), coalesce(c.rework, 0),
         (oee_metrics(t.run_s, t.unplanned_s, c.ideal_s, c.good, c.reject + c.rework)).*
  from t full join c on c.b = t.b and coalesce(c.m, -1) = coalesce(t.m, -1)
  order by 1, 2
$function$;

create function oee_report_raw(p_grain text, p_from timestamp with time zone, p_to timestamp with time zone, p_machine integer DEFAULT NULL::integer, p_by text DEFAULT 'plant'::text, p_version bigint DEFAULT NULL::bigint, p_now timestamp with time zone DEFAULT now())
 RETURNS TABLE(bucket timestamp with time zone, machine_id integer, run_s double precision, unplanned_s double precision, planned_stop_s double precision, ideal_s double precision, good bigint, reject bigint, rework bigint, availability double precision, performance double precision, quality double precision, oee double precision)
 LANGUAGE sql
 STABLE
AS $function$
  with cal as (
    select c.hour,
           case p_grain when 'hour' then c.hour when 'shift' then c.shift_start
                        when 'day' then c.day_start when 'week' then c.week_start else p_from end as b
    from calendar_hour c
    where c.hour >= p_from and c.hour < p_to
  ),
  d as (select * from segment_class_asof(p_version)),
  lh as (select * from lamp_intervals_hourly(p_from, p_to,
           case when p_machine is null then null else array[p_machine] end, p_now)),
  t as (
    select cal.b, case when p_by = 'machine' then lh.machine_id end as m,
           sum(lh.seconds) filter (where d.time_class = 'running') as run_s,
           sum(lh.seconds) filter (where d.time_class = 'unplanned_stop') as unplanned_s,
           sum(lh.seconds) filter (where d.time_class = 'planned_stop') as planned_stop_s
    from lh
    join cal on cal.hour = lh.hour
    join d on d.color_id = lh.color_id and d.supply_id = lh.supply_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
    group by 1, 2
  ),
  c as (
    select cal.b, case when p_by = 'machine' then pc.machine_id end as m,
           sum((pc.good + pc.reject + pc.rework) * mp.ideal_cycle_s)::double precision as ideal_s,
           sum(pc.good)::bigint as good, sum(pc.reject)::bigint as reject, sum(pc.rework)::bigint as rework
    from part_count pc
    join cal on cal.hour = date_bin('1 hour', pc.ts, '2000-01-01')
    join machine_product mp on mp.machine_id = pc.machine_id and mp.product_id = pc.product_id
    where pc.ts >= p_from and pc.ts < p_to
      and (p_machine is null or pc.machine_id = p_machine)
    group by 1, 2
  )
  select coalesce(t.b, c.b), coalesce(t.m, c.m),
         coalesce(t.run_s, 0), coalesce(t.unplanned_s, 0), coalesce(t.planned_stop_s, 0),
         coalesce(c.ideal_s, 0), coalesce(c.good, 0), coalesce(c.reject, 0), coalesce(c.rework, 0),
         (oee_metrics(t.run_s, t.unplanned_s, c.ideal_s, c.good, c.reject + c.rework)).*
  from t full join c on c.b = t.b and coalesce(c.m, -1) = coalesce(t.m, -1)
  order by 1, 2
$function$;

create view bi_oee_shift_machine as
select r.bucket as shift_start, c.production_date, c.shift_no,
       a.code as area, l.code as line, m.code as machine,
       r.run_s, r.unplanned_s, r.planned_stop_s, r.ideal_s, r.good, r.reject as scrap, r.rework,
       r.availability, r.performance, r.quality, r.oee
from oee_report('shift', now() - interval '90 days', now(), null, 'machine') r
join calendar_hour c on c.hour = r.bucket
join machine m on m.id = r.machine_id
join line l on l.id = m.line_id
join area a on a.id = l.area_id;

create view bi_oee_day_plant as
select r.bucket as day_start, c.production_date,
       r.run_s, r.unplanned_s, r.planned_stop_s, r.ideal_s, r.good, r.reject as scrap, r.rework,
       r.availability, r.performance, r.quality, r.oee
from oee_report('day', now() - interval '400 days', now(), null, 'plant') r
join calendar_hour c on c.hour = r.bucket;

create view ch_feeder_chain as select leaf, member, depth from feeder_chain();

create view ch_plant as select extract(epoch from ems_stale_after)::int as stale_s from plant order by id limit 1;
