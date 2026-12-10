-- Quantities as ISO 22400-2 defines them: good (GQ, right first time), scrap (SQ, the
-- message's "reject"), rework (RQ). Produced quantity PQ = GQ + SQ + RQ.
-- Quality ratio = GQ / PQ: a reworked part is a quality loss even if it is good later.
alter table part_count add column rework int not null default 0 check (rework >= 0);

-- Count board target. Good quantity = OEE x planned production time / ideal cycle, so the
-- target to date is planned time so far / ideal cycle x the OEE the plant plans to reach.
alter table plant add column target_oee numeric(4,3) not null default 0.600
  check (target_oee > 0 and target_oee <= 1);

-- The continuous aggregate gets a rework column: recreate it (refreshed by the service
-- right after migrating, since a refresh cannot run inside a transaction).
drop view if exists bi_oee_shift_machine;
drop view if exists bi_oee_day_plant;
drop function if exists oee_report(text, timestamptz, timestamptz, smallint, text, bigint);
drop function if exists oee_report_raw(text, timestamptz, timestamptz, smallint, text, bigint, timestamptz);
drop materialized view part_count_hourly;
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

create function oee_report(p_grain text, p_from timestamptz, p_to timestamptz,
                           p_machine smallint default null, p_by text default 'plant',
                           p_version bigint default null)
returns table (bucket timestamptz, machine_id smallint,
               run_s double precision, unplanned_s double precision, planned_stop_s double precision,
               ideal_s double precision, good bigint, reject bigint, rework bigint,
               availability double precision, performance double precision,
               quality double precision, oee double precision)
language sql stable as $$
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
  from t full join c on c.b = t.b and c.m is not distinct from t.m
  order by 1, 2
$$;

create function oee_report_raw(p_grain text, p_from timestamptz, p_to timestamptz,
                               p_machine smallint default null, p_by text default 'plant',
                               p_version bigint default null, p_now timestamptz default now())
returns table (bucket timestamptz, machine_id smallint,
               run_s double precision, unplanned_s double precision, planned_stop_s double precision,
               ideal_s double precision, good bigint, reject bigint, rework bigint,
               availability double precision, performance double precision,
               quality double precision, oee double precision)
language sql stable as $$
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
  from t full join c on c.b = t.b and c.m is not distinct from t.m
  order by 1, 2
$$;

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
