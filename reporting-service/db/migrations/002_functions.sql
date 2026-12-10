-- ============================================================ calendar
create or replace function fill_calendar(p_from timestamptz, p_to timestamptz) returns int
language sql as $$
  with p as (select timezone tz, day_start ds, shift_hours sh from plant limit 1),
  h as (
    select g as hour, (g at time zone p.tz) - p.ds as l, p.*
    from p, generate_series(date_bin('1 hour', p_from, '2000-01-01'), p_to, interval '1 hour') g
  ),
  ins as (
    insert into calendar_hour
    select hour,
           l::date,
           (extract(hour from l)::int / sh + 1)::smallint,
           (date_trunc('day', l) + ds + make_interval(hours => (extract(hour from l)::int / sh) * sh)) at time zone tz,
           (date_trunc('day', l) + ds) at time zone tz,
           (date_trunc('week', l) + ds) at time zone tz
    from h
    on conflict (hour) do nothing
    returning 1
  )
  select count(*)::int from ins
$$;

-- ============================================================ the OEE formula (the only place it exists)
-- Availability = run / planned production time   (planned = run + unplanned stops)
-- Performance  = ideal time for the parts made / run time
-- Quality      = good / (good + reject)
-- OEE          = A * P * Q   (= good * ideal cycle / planned time, when one product)
create or replace function oee_metrics(
  run_s double precision, unplanned_s double precision, ideal_s double precision, good bigint, reject bigint,
  out availability double precision, out performance double precision,
  out quality double precision, out oee double precision)
language sql immutable parallel safe as $$
  select a, p, q,
         case when coalesce(run_s, 0) + coalesce(unplanned_s, 0) = 0 then null
              else a * coalesce(p, 0) * coalesce(q, 1) end
  from (select
          coalesce(run_s, 0) / nullif(coalesce(run_s, 0) + coalesce(unplanned_s, 0), 0) as a,
          coalesce(ideal_s, 0) / nullif(run_s, 0) as p,
          coalesce(good, 0)::double precision / nullif(coalesce(good, 0) + coalesce(reject, 0), 0) as q) x
$$;

-- ============================================================ definitions as of a version
create or replace function color_map_asof(p_version bigint)
returns table (color_id smallint, state_id smallint, valid_from timestamptz, valid_to timestamptz, version bigint)
language sql stable as $$
  select color_id, state_id, valid_from,
         coalesce(lead(valid_from) over (partition by color_id order by valid_from), 'infinity'),
         version
  from (select distinct on (color_id, valid_from) *
        from color_state_map
        where p_version is null or version <= p_version
        order by color_id, valid_from, version desc) x
$$;

create or replace function state_rule_asof(p_version bigint)
returns table (state_id smallint, time_class time_class, valid_from timestamptz, valid_to timestamptz, version bigint)
language sql stable as $$
  select state_id, time_class, valid_from,
         coalesce(lead(valid_from) over (partition by state_id order by valid_from), 'infinity'),
         version
  from (select distinct on (state_id, valid_from) *
        from state_oee_rule
        where p_version is null or version <= p_version
        order by state_id, valid_from, version desc) x
$$;

-- colour -> state -> time class, as intervals of event time. A handful of rows.
create or replace function color_class_asof(p_version bigint)
returns table (color_id smallint, state_id smallint, time_class time_class, valid_from timestamptz, valid_to timestamptz)
language sql stable as $$
  select m.color_id, m.state_id, r.time_class,
         greatest(m.valid_from, r.valid_from), least(m.valid_to, r.valid_to)
  from color_map_asof(p_version) m
  join state_rule_asof(p_version) r
    on r.state_id = m.state_id and r.valid_from < m.valid_to and m.valid_from < r.valid_to
$$;

create or replace function current_definition_version() returns bigint language sql stable as $$
  select greatest((select max(version) from color_state_map), (select max(version) from state_oee_rule))
$$;

-- ============================================================ raw lamp events -> seconds per hour and colour
-- An interval lasts from one event to the next event of the same machine. The state at
-- p_from comes from the last event before it. The last interval stays open until
-- min(p_to, p_now).
create or replace function lamp_intervals_hourly(p_from timestamptz, p_to timestamptz,
                                      p_machines smallint[] default null, p_now timestamptz default now())
returns table (machine_id smallint, hour timestamptz, color_id smallint, seconds double precision, entries int)
language sql stable as $$
  with ev as (
    select e.machine_id, e.ts, e.seq, e.color_id
    from lamp_event e
    where e.ts >= p_from and e.ts < p_to
      and (p_machines is null or e.machine_id = any (p_machines))
    union all
    select m.id, p_from, -1, s.color_id
    from machine m
    cross join lateral (
      select e.color_id from lamp_event e
      where e.machine_id = m.id and e.ts < p_from and e.ts >= p_from - interval '35 days'
      order by e.ts desc, e.seq desc limit 1) s
    where p_machines is null or m.id = any (p_machines)
  ),
  iv as (
    select machine_id, color_id, ts as s,
           seq >= 0 and color_id is distinct from lag(color_id) over w as is_entry,
           coalesce(lead(ts) over w, least(p_to, p_now)) as e
    from ev
    window w as (partition by machine_id order by ts, seq)
  )
  select iv.machine_id, h.hour, iv.color_id,
         sum(extract(epoch from least(iv.e, h.hour + interval '1 hour') - greatest(iv.s, h.hour)))::double precision,
         (count(*) filter (where iv.is_entry and iv.s >= h.hour))::int
  from iv
  cross join lateral generate_series(date_bin('1 hour', iv.s, '2000-01-01'),
                                     iv.e - interval '1 microsecond', interval '1 hour') h(hour)
  where iv.e > iv.s
  group by 1, 2, 3
$$;

-- Recompute lamp_hourly for [p_from, p_to) and the given machines (null = all).
create or replace function rollup_lamp(p_from timestamptz, p_to timestamptz, p_machines smallint[] default null,
                            p_now timestamptz default now()) returns int
language plpgsql as $$
declare n int;
begin
  delete from lamp_hourly
   where hour >= p_from and hour < p_to
     and (p_machines is null or machine_id = any (p_machines));
  insert into lamp_hourly (machine_id, hour, color_id, seconds, entries)
  select * from lamp_intervals_hourly(p_from, p_to, p_machines, p_now);
  get diagnostics n = row_count;
  return n;
end $$;

-- Called by the service after ingest and once a minute. Machines with new or late
-- events are recomputed from their earliest dirty hour; every machine's last
-- few minutes are recomputed because open intervals keep growing.
create or replace function refresh_lamp_rollup(p_now timestamptz default now()) returns int
language plpgsql as $$
declare
  r record;
  n int := 0;
  v_to timestamptz := date_bin('1 hour', p_now, '2000-01-01') + interval '1 hour';
  v_recent timestamptz := date_bin('1 hour', p_now - interval '10 minutes', '2000-01-01');
begin
  if not pg_try_advisory_xact_lock(4711) then
    return -1;   -- another refresh is running
  end if;
  for r in
    with d as (delete from rollup_dirty returning machine_id, hour),
         m as (select machine_id, min(hour) h from d group by machine_id)
    select h, array_agg(machine_id) ms from m where h < v_recent group by h
  loop
    n := n + rollup_lamp(r.h, v_to, r.ms, p_now);
  end loop;
  n := n + rollup_lamp(v_recent, v_to, null, p_now);
  return n;
end $$;

-- ============================================================ reports
-- One function serves every period and every definition version.
--   p_grain     hour | shift | day | week | all (one row for the whole range)
--   p_machine   one machine, or null for all
--   p_by        machine (one row per machine and period) | plant (summed, then the formula)
--   p_version   definitions as of this version; null = latest
create or replace function oee_report(p_grain text, p_from timestamptz, p_to timestamptz,
                           p_machine smallint default null, p_by text default 'plant',
                           p_version bigint default null)
returns table (bucket timestamptz, machine_id smallint,
               run_s double precision, unplanned_s double precision, planned_stop_s double precision,
               ideal_s double precision, good bigint, reject bigint,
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
  d as (select * from color_class_asof(p_version)),
  -- Collapse to (hour, colour) first: definitions and the calendar are hourly, so
  -- nothing finer is needed before they are applied. Per machine only when asked.
  lh as (
    select l.hour, case when p_by = 'machine' then l.machine_id end as m, l.color_id, sum(l.seconds) as s
    from lamp_hourly l
    where l.hour >= p_from and l.hour < p_to
      and (p_machine is null or l.machine_id = p_machine)
    group by 1, 2, 3
  ),
  t as (
    select cal.b, lh.m,
           sum(lh.s) filter (where d.time_class = 'running') as run_s,
           sum(lh.s) filter (where d.time_class = 'unplanned_stop') as unplanned_s,
           sum(lh.s) filter (where d.time_class = 'planned_stop') as planned_stop_s
    from lh
    join cal on cal.hour = lh.hour
    join d on d.color_id = lh.color_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
    group by 1, 2
  ),
  pc as (
    select p.hour, case when p_by = 'machine' then p.machine_id end as m,
           sum((p.good + p.reject) * mp.ideal_cycle_s)::double precision as ideal_s,
           sum(p.good)::bigint as good, sum(p.reject)::bigint as reject
    from part_count_hourly p
    join machine_product mp on mp.machine_id = p.machine_id and mp.product_id = p.product_id
    where p.hour >= p_from and p.hour < p_to
      and (p_machine is null or p.machine_id = p_machine)
    group by 1, 2
  ),
  c as (
    select cal.b, pc.m, sum(pc.ideal_s) as ideal_s, sum(pc.good)::bigint as good, sum(pc.reject)::bigint as reject
    from pc join cal on cal.hour = pc.hour
    group by 1, 2
  )
  select coalesce(t.b, c.b), coalesce(t.m, c.m),
         coalesce(t.run_s, 0), coalesce(t.unplanned_s, 0), coalesce(t.planned_stop_s, 0),
         coalesce(c.ideal_s, 0), coalesce(c.good, 0), coalesce(c.reject, 0),
         (oee_metrics(t.run_s, t.unplanned_s, c.ideal_s, c.good, c.reject)).*
  from t full join c on c.b = t.b and c.m is not distinct from t.m
  order by 1, 2
$$;

-- Same report straight from raw events: the baseline for the benchmark and a
-- cross-check in the tests. Must return the same numbers as oee_report.
create or replace function oee_report_raw(p_grain text, p_from timestamptz, p_to timestamptz,
                               p_machine smallint default null, p_by text default 'plant',
                               p_version bigint default null, p_now timestamptz default now())
returns table (bucket timestamptz, machine_id smallint,
               run_s double precision, unplanned_s double precision, planned_stop_s double precision,
               ideal_s double precision, good bigint, reject bigint,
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
  d as (select * from color_class_asof(p_version)),
  lh as (select * from lamp_intervals_hourly(p_from, p_to,
           case when p_machine is null then null else array[p_machine] end, p_now)),
  t as (
    select cal.b, case when p_by = 'machine' then lh.machine_id end as m,
           sum(lh.seconds) filter (where d.time_class = 'running') as run_s,
           sum(lh.seconds) filter (where d.time_class = 'unplanned_stop') as unplanned_s,
           sum(lh.seconds) filter (where d.time_class = 'planned_stop') as planned_stop_s
    from lh
    join cal on cal.hour = lh.hour
    join d on d.color_id = lh.color_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
    group by 1, 2
  ),
  c as (
    select cal.b, case when p_by = 'machine' then pc.machine_id end as m,
           sum((pc.good + pc.reject) * mp.ideal_cycle_s)::double precision as ideal_s,
           sum(pc.good)::bigint as good, sum(pc.reject)::bigint as reject
    from part_count pc
    join cal on cal.hour = date_bin('1 hour', pc.ts, '2000-01-01')
    join machine_product mp on mp.machine_id = pc.machine_id and mp.product_id = pc.product_id
    where pc.ts >= p_from and pc.ts < p_to
      and (p_machine is null or pc.machine_id = p_machine)
    group by 1, 2
  )
  select coalesce(t.b, c.b), coalesce(t.m, c.m),
         coalesce(t.run_s, 0), coalesce(t.unplanned_s, 0), coalesce(t.planned_stop_s, 0),
         coalesce(c.ideal_s, 0), coalesce(c.good, 0), coalesce(c.reject, 0),
         (oee_metrics(t.run_s, t.unplanned_s, c.ideal_s, c.good, c.reject)).*
  from t full join c on c.b = t.b and c.m is not distinct from t.m
  order by 1, 2
$$;

-- Lost time by state (downtime Pareto). Seconds and how often the state was entered.
create or replace function loss_by_state(p_from timestamptz, p_to timestamptz,
                              p_machine smallint default null, p_version bigint default null)
returns table (state_id smallint, time_class time_class, seconds double precision, entries bigint)
language sql stable as $$
  select d.state_id, d.time_class, sum(lh.seconds), sum(lh.entries)::bigint
  from lamp_hourly lh
  join color_class_asof(p_version) d
    on d.color_id = lh.color_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
  where lh.hour >= p_from and lh.hour < p_to
    and (p_machine is null or lh.machine_id = p_machine)
  group by 1, 2
  order by 3 desc
$$;

-- State intervals for a timeline (Gantt), straight from raw events, with states
-- resolved under the chosen definition version.
create or replace function state_timeline(p_from timestamptz, p_to timestamptz, p_machines smallint[],
                               p_version bigint default null, p_now timestamptz default now())
returns table (machine_id smallint, s timestamptz, e timestamptz, color_id smallint, state_id smallint, time_class time_class)
language sql stable as $$
  with ev as (
    select e.machine_id, e.ts, e.seq, e.color_id from lamp_event e
    where e.ts >= p_from and e.ts < p_to and e.machine_id = any (p_machines)
    union all
    select m, p_from, -1, s.color_id
    from unnest(p_machines) m
    cross join lateral (
      select e.color_id from lamp_event e
      where e.machine_id = m and e.ts < p_from and e.ts >= p_from - interval '35 days'
      order by e.ts desc, e.seq desc limit 1) s
  ),
  iv as (
    select machine_id, color_id, ts as s,
           coalesce(lead(ts) over (partition by machine_id order by ts, seq), least(p_to, p_now)) as e
    from ev
  )
  select iv.machine_id, iv.s, iv.e, iv.color_id, d.state_id, d.time_class
  from iv
  left join color_class_asof(p_version) d
    on d.color_id = iv.color_id and iv.s >= d.valid_from and iv.s < d.valid_to
  where iv.e > iv.s
  order by 1, 2
$$;
