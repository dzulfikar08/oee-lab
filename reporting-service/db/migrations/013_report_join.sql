-- Reports by machine joined time and parts on "c.m is not distinct from t.m", which PostgreSQL
-- cannot hash: it matched on the bucket only and compared machines pair by pair. With 20,000
-- machines an hour's report by machine took 18 s (325 million rows thrown away). The same join on
-- coalesce(m, -1) is a plain equality (m is null when reporting by plant; ids are never negative).

create or replace function oee_report(p_grain text, p_from timestamptz, p_to timestamptz,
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
  from t full join c on c.b = t.b and coalesce(c.m, -1) = coalesce(t.m, -1)
  order by 1, 2
$$;

create or replace function oee_report_raw(p_grain text, p_from timestamptz, p_to timestamptz,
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
  from t full join c on c.b = t.b and coalesce(c.m, -1) = coalesce(t.m, -1)
  order by 1, 2
$$;
