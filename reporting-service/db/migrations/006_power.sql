-- Power supply from the energy monitoring system (EMS).
--
-- When a feeder loses power, the machines on it go dark mid-state: their edge cannot
-- publish, so the lamp data simply stops and the last colour appears to continue.
-- The EMS (on its own UPS, measuring at the panels) is the only source that knows.
-- Rule: the EMS decides. If it says a machine's feeder (or any feeder upstream) is dead,
-- that time is a power loss with the EMS's cause, whatever the lamp last said. If it says
-- energized, the lamp decides. If there is no fresh EMS data, the lamp decides and the
-- time is marked "no EMS data". Nothing is inferred from patterns in the lamp data.

alter table plant add column ems_stale_after interval not null default '15 minutes';

create table feeder (
  id         smallserial primary key,
  code       text not null unique,
  name       text not null,
  parent_id  smallint references feeder
);
alter table machine add column feeder_id smallint references feeder;

-- The supply of a machine for a stretch of time. Facts, not meanings.
create table supply_status (
  id         smallint primary key,
  code       text not null unique,
  name       text not null,
  energized  boolean            -- null: not known
);
insert into supply_status values
  (1, 'ENERGIZED',     'Energized (EMS)',           true),
  (2, 'NO_EMS_DATA',   'No EMS data',               null),
  (3, 'DEAD_UTILITY',  'No power: utility supply',  false),
  (4, 'DEAD_TRIP',     'No power: breaker trip',    false),
  (5, 'DEAD_ISOLATED', 'No power: isolated',        false),
  (6, 'DEAD_UNKNOWN',  'No power: cause unknown',   false);

-- Raw EMS reports, one per change and heartbeat. Append-only like the other raw events.
create table power_event (
  feeder_id    smallint not null,
  ts           timestamptz not null,
  seq          bigint not null,
  supply_id    smallint not null check (supply_id in (1, 3, 4, 5, 6)),
  voltage_v    real,
  received_at  timestamptz not null default now(),
  primary key (feeder_id, ts, seq)
);
select create_hypertable('power_event', by_range('ts', interval '30 days'));
alter table power_event set (timescaledb.compress, timescaledb.compress_segmentby = 'feeder_id',
                             timescaledb.compress_orderby = 'ts desc, seq desc');
select add_compression_policy('power_event', interval '14 days');
create trigger power_event_append_only before update or delete on power_event
  for each row execute function forbid_update_delete();

-- Business states for power loss, and what each EMS cause means (versioned, like colours).
insert into machine_state (id, code, name) values
  (9,  'POWER_OUTAGE',   'Power outage (utility)'),
  (10, 'POWER_TRIP',     'Power trip'),
  (11, 'POWER_ISOLATED', 'Isolated for maintenance'),
  (12, 'NO_POWER',       'No power, cause unknown');

create table supply_state_map (
  version      bigint primary key default nextval('definition_version_seq'),
  supply_id    smallint not null references supply_status,
  state_id     smallint not null references machine_state,
  valid_from   timestamptz not null check (extract(epoch from valid_from)::numeric % 3600 = 0),
  recorded_at  timestamptz not null default now(),
  recorded_by  text not null,
  reason       text not null
);
create trigger supply_state_map_append_only before update or delete on supply_state_map
  for each row execute function forbid_update_delete();

insert into supply_state_map (supply_id, state_id, valid_from, recorded_by, reason)
select s, st, '2024-01-01 06:00+08', 'seed', 'Power loss as reported by the EMS'
from (values (3, 9), (4, 10), (5, 11), (6, 12)) v(s, st);

-- A utility outage is lost production time like any other unplanned stop. A plant that
-- wants "OEE under our control" adds a rule making it a planned stop instead.
insert into state_oee_rule (state_id, time_class, valid_from, recorded_by, reason)
select s, t::time_class, '2024-01-01 06:00+08', 'seed', 'Initial OEE rules for power loss'
from (values (9, 'unplanned_stop'), (10, 'unplanned_stop'), (11, 'planned_stop'), (12, 'unplanned_stop')) v(s, t);

-- ============================================================ supply intervals
create function feeder_chain()
returns table (leaf smallint, member smallint, depth int)
language sql stable as $$
  with recursive c as (
    select id as leaf, id as member, 0 as depth, parent_id from feeder
    union all
    select c.leaf, f.id, c.depth + 1, f.parent_id from c join feeder f on f.id = c.parent_id
  )
  select leaf, member, depth from c
$$;

-- Supply status of each feeder's machines over [p_from, p_to). A report holds until the
-- next one, but never longer than plant.ems_stale_after: after that it is "no EMS data".
-- A dead feeder upstream wins over everything below it (its cause is used).
create function supply_segments(p_from timestamptz, p_to timestamptz)
returns table (feeder_id smallint, s timestamptz, e timestamptz, supply_id smallint)
language sql stable as $$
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
$$;

-- ============================================================ lamp time x supply time
-- Lamp intervals as before, cut wherever the supply status changes.
create function machine_segments(p_from timestamptz, p_to timestamptz,
                                 p_machines smallint[] default null, p_now timestamptz default now())
returns table (machine_id smallint, s timestamptz, e timestamptz, color_id smallint, supply_id smallint, is_entry boolean)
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
  ),
  sup as (select * from supply_segments(p_from, p_to))
  select iv.machine_id,
         greatest(iv.s, coalesce(u.s, iv.s)), least(iv.e, coalesce(u.e, iv.e)),
         iv.color_id, coalesce(u.supply_id, 2::smallint),
         (iv.is_entry and coalesce(u.s, iv.s) <= iv.s) or (u.s > iv.s and u.supply_id <> 1)
  from iv
  join machine m on m.id = iv.machine_id
  left join sup u on u.feeder_id = m.feeder_id and u.s < iv.e and u.e > iv.s
  where iv.e > iv.s
$$;

drop function lamp_intervals_hourly(timestamptz, timestamptz, smallint[], timestamptz);
create function lamp_intervals_hourly(p_from timestamptz, p_to timestamptz,
                                      p_machines smallint[] default null, p_now timestamptz default now())
returns table (machine_id smallint, hour timestamptz, color_id smallint, supply_id smallint, seconds double precision, entries int)
language sql stable as $$
  select g.machine_id, h.hour, g.color_id, g.supply_id,
         sum(extract(epoch from least(g.e, h.hour + interval '1 hour') - greatest(g.s, h.hour)))::double precision,
         (count(*) filter (where g.is_entry and g.s >= h.hour))::int
  from machine_segments(p_from, p_to, p_machines, p_now) g
  cross join lateral generate_series(date_bin('1 hour', g.s, '2000-01-01'),
                                     g.e - interval '1 microsecond', interval '1 hour') h(hour)
  where g.e > g.s
  group by 1, 2, 3, 4
$$;

-- ============================================================ hourly rollup, now per colour and supply
drop table lamp_hourly;
create table lamp_hourly (
  machine_id  smallint not null,
  hour        timestamptz not null,
  color_id    smallint not null,
  supply_id   smallint not null,
  seconds     double precision not null,
  entries     int not null,
  primary key (machine_id, hour, color_id, supply_id)
);
select create_hypertable('lamp_hourly', by_range('hour', interval '30 days'));
alter table lamp_hourly set (timescaledb.compress, timescaledb.compress_segmentby = 'machine_id',
                             timescaledb.compress_orderby = 'hour desc, color_id, supply_id');
select add_compression_policy('lamp_hourly', interval '7 days');

create or replace function rollup_lamp(p_from timestamptz, p_to timestamptz, p_machines smallint[] default null,
                                       p_now timestamptz default now()) returns int
language plpgsql as $$
declare n int;
begin
  delete from lamp_hourly
   where hour >= p_from and hour < p_to
     and (p_machines is null or machine_id = any (p_machines));
  insert into lamp_hourly (machine_id, hour, color_id, supply_id, seconds, entries)
  select * from lamp_intervals_hourly(p_from, p_to, p_machines, p_now);
  get diagnostics n = row_count;
  return n;
end $$;

-- ============================================================ definitions: colour and supply -> state -> class
create function supply_map_asof(p_version bigint)
returns table (supply_id smallint, state_id smallint, valid_from timestamptz, valid_to timestamptz)
language sql stable as $$
  with r as (
    select distinct on (supply_id, valid_from) supply_id, state_id, valid_from, version
    from supply_state_map
    where p_version is null or version <= p_version
    order by supply_id, valid_from, version desc
  )
  select supply_id, state_id, valid_from,
         coalesce(lead(valid_from) over (partition by supply_id order by valid_from), 'infinity')
  from r
  union all
  -- before a supply had a meaning, the lamp's meaning applies
  select supply_id, null, '-infinity', min(valid_from) from r group by supply_id
$$;

drop function color_class_asof(bigint);
create function segment_class_asof(p_version bigint)
returns table (color_id smallint, supply_id smallint, state_id smallint, time_class time_class,
               valid_from timestamptz, valid_to timestamptz)
language sql stable as $$
  with cm as (select * from color_map_asof(p_version)),
  sm as (select * from supply_map_asof(p_version)),
  pairs as (
    select cm.color_id, ss.id as supply_id,
           coalesce(sm.state_id, cm.state_id) as state_id,
           greatest(cm.valid_from, coalesce(sm.valid_from, '-infinity')) as vf,
           least(cm.valid_to, coalesce(sm.valid_to, 'infinity')) as vt
    from cm
    cross join supply_status ss
    left join sm on sm.supply_id = ss.id
    where sm.supply_id is null or (sm.valid_from < cm.valid_to and cm.valid_from < sm.valid_to)
  )
  select p.color_id, p.supply_id, p.state_id, r.time_class,
         greatest(p.vf, r.valid_from), least(p.vt, r.valid_to)
  from pairs p
  join state_rule_asof(p_version) r
    on r.state_id = p.state_id and r.valid_from < p.vt and p.vf < r.valid_to
$$;

create or replace function current_definition_version() returns bigint language sql stable as $$
  select greatest((select max(version) from color_state_map), (select max(version) from state_oee_rule),
                  (select max(version) from supply_state_map))
$$;

-- ============================================================ reports, reading colour and supply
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

create or replace function loss_by_state(p_from timestamptz, p_to timestamptz,
                              p_machine smallint default null, p_version bigint default null)
returns table (state_id smallint, time_class time_class, seconds double precision, entries bigint)
language sql stable as $$
  select d.state_id, d.time_class, sum(lh.seconds), sum(lh.entries)::bigint
  from lamp_hourly lh
  join segment_class_asof(p_version) d
    on d.color_id = lh.color_id and d.supply_id = lh.supply_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
  where lh.hour >= p_from and lh.hour < p_to
    and (p_machine is null or lh.machine_id = p_machine)
  group by 1, 2
  order by 3 desc
$$;

-- How much machine time the EMS could vouch for (data quality, shown with the losses).
create function supply_coverage(p_from timestamptz, p_to timestamptz, p_machine smallint default null)
returns table (supply_id smallint, seconds double precision)
language sql stable as $$
  select supply_id, sum(seconds) from lamp_hourly
  where hour >= p_from and hour < p_to and (p_machine is null or machine_id = p_machine)
  group by 1 order by 1
$$;

drop function state_timeline(timestamptz, timestamptz, smallint[], bigint, timestamptz);
create function state_timeline(p_from timestamptz, p_to timestamptz, p_machines smallint[],
                               p_version bigint default null, p_now timestamptz default now())
returns table (machine_id smallint, s timestamptz, e timestamptz, color_id smallint, supply_id smallint,
               state_id smallint, time_class time_class)
language sql stable as $$
  select g.machine_id, g.s, g.e, g.color_id, g.supply_id, d.state_id, d.time_class
  from machine_segments(p_from, p_to, p_machines, p_now) g
  left join segment_class_asof(p_version) d
    on d.color_id = g.color_id and d.supply_id = g.supply_id and g.s >= d.valid_from and g.s < d.valid_to
  where g.e > g.s
  order by 1, 2
$$;

-- Rebuild the rollup for whatever raw history exists (feeders are linked by the service
-- right after this migration, so rebuild_rollups() is called from there).
create function rebuild_rollups() returns int
language plpgsql as $$
declare
  a timestamptz;
  b timestamptz;
  n int := 0;
begin
  select date_bin('1 hour', min(ts), '2000-01-01') into a from lamp_event;
  if a is null then return 0; end if;
  b := date_bin('1 hour', now(), '2000-01-01') + interval '1 hour';
  while a < b loop
    n := n + rollup_lamp(a, least(a + interval '30 days', b));
    a := a + interval '30 days';
  end loop;
  return n;
end $$;
