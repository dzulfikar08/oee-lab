-- Stop reasons, coded to standards so the history is usable for reliability work and
-- predictive maintenance later:
--   ISO 22400-2  the time element a stop belongs to (ADOT down, AUST setup, ADET delay, PDOT planned)
--   ISO 14224    for failures: failure mode, failure mechanism, failure cause, maintainable item
-- The lamp (and the EMS) still decide how time counts in OEE. A reason says why.

alter table machine_state add column iso22400_element text
  check (iso22400_element in ('APT', 'ADOT', 'AUST', 'ADET', 'PDOT'));
update machine_state set iso22400_element = case code
  when 'RUNNING' then 'APT'
  when 'MINOR_STOP' then 'ADOT' when 'BREAKDOWN' then 'ADOT'
  when 'CHANGEOVER' then 'AUST'
  when 'IDLE' then 'ADET'
  when 'POWER_OUTAGE' then 'ADOT' when 'POWER_TRIP' then 'ADOT' when 'NO_POWER' then 'ADOT'
  else 'PDOT' end;

create table iso14224_failure_mode (code text primary key, name text not null);
create table iso14224_failure_mechanism (code text primary key, name text not null);
create table iso14224_failure_cause (code text primary key, name text not null);

-- The plant's reason catalogue (loaded from contract/reasons/catalogue.json).
create table reason_code (
  id                 smallserial primary key,
  code               text not null unique,
  name               text not null,
  iso22400_element   text not null check (iso22400_element in ('ADOT', 'AUST', 'ADET', 'PDOT')),
  is_failure         boolean not null,
  default_mode       text references iso14224_failure_mode,
  default_mechanism  text references iso14224_failure_mechanism
);

-- Raw reason entries. The newest entry for a stop wins (a stop is the lamp change at or just
-- before stop_ts, see machine_segments); older ones stay (corrections are
-- new rows). Partitioned by the stop's start, which is how reports look them up.
create table stop_reason (
  machine_id         smallint not null,
  stop_ts            timestamptz not null,
  ts                 timestamptz not null,       -- when it was entered
  seq                bigint not null,
  reason_id          smallint not null,
  failure_mode       text,
  failure_mechanism  text,
  failure_cause      text,
  item               text,
  note               text,
  received_at        timestamptz not null default now(),
  primary key (machine_id, stop_ts, ts, seq)
);
select create_hypertable('stop_reason', by_range('stop_ts', interval '30 days'));
alter table stop_reason set (timescaledb.compress, timescaledb.compress_segmentby = 'machine_id',
                             timescaledb.compress_orderby = 'stop_ts desc, ts desc, seq desc');
select add_compression_policy('stop_reason', interval '60 days');
create trigger stop_reason_append_only before update or delete on stop_reason
  for each row execute function forbid_update_delete();

-- ============================================================ segments now carry the reason
drop function state_timeline(timestamptz, timestamptz, smallint[], bigint, timestamptz);
drop function lamp_intervals_hourly(timestamptz, timestamptz, smallint[], timestamptz);
drop function machine_segments(timestamptz, timestamptz, smallint[], timestamptz);

create function machine_segments(p_from timestamptz, p_to timestamptz,
                                 p_machines smallint[] default null, p_now timestamptz default now())
returns table (machine_id smallint, s timestamptz, e timestamptz, color_id smallint, supply_id smallint,
               reason_id smallint, is_entry boolean)
language sql stable as $$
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
           null::timestamptz as entered, null::bigint as rseq, null::smallint as reason_id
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
         iv.color_id, coalesce(u.supply_id, 2::smallint), coalesce(rs.reason_id, 0::smallint),
         (iv.is_entry and coalesce(u.s, iv.s) <= iv.s) or (u.s > iv.s and u.supply_id <> 1)
  from iv
  join machine m on m.id = iv.machine_id
  left join sup u on u.feeder_id = m.feeder_id and u.s < iv.e and u.e > iv.s
  left join rs on rs.machine_id = iv.machine_id and rs.start_ts = iv.start_ts
  where iv.e > iv.s
$$;

create function lamp_intervals_hourly(p_from timestamptz, p_to timestamptz,
                                      p_machines smallint[] default null, p_now timestamptz default now())
returns table (machine_id smallint, hour timestamptz, color_id smallint, supply_id smallint, reason_id smallint,
               seconds double precision, entries int)
language sql stable as $$
  select g.machine_id, h.hour, g.color_id, g.supply_id, g.reason_id,
         sum(extract(epoch from least(g.e, h.hour + interval '1 hour') - greatest(g.s, h.hour)))::double precision,
         (count(*) filter (where g.is_entry and g.s >= h.hour))::int
  from machine_segments(p_from, p_to, p_machines, p_now) g
  cross join lateral generate_series(date_bin('1 hour', g.s, '2000-01-01'),
                                     g.e - interval '1 microsecond', interval '1 hour') h(hour)
  where g.e > g.s
  group by 1, 2, 3, 4, 5
$$;

drop table lamp_hourly;
create table lamp_hourly (
  machine_id  smallint not null,
  hour        timestamptz not null,
  color_id    smallint not null,
  supply_id   smallint not null,
  reason_id   smallint not null,          -- 0: no reason given
  seconds     double precision not null,
  entries     int not null,
  primary key (machine_id, hour, color_id, supply_id, reason_id)
);
select create_hypertable('lamp_hourly', by_range('hour', interval '30 days'));
alter table lamp_hourly set (timescaledb.compress, timescaledb.compress_segmentby = 'machine_id',
                             timescaledb.compress_orderby = 'hour desc, color_id, supply_id, reason_id');
select add_compression_policy('lamp_hourly', interval '7 days');

create or replace function rollup_lamp(p_from timestamptz, p_to timestamptz, p_machines smallint[] default null,
                                       p_now timestamptz default now()) returns int
language plpgsql as $$
declare n int;
begin
  delete from lamp_hourly
   where hour >= p_from and hour < p_to
     and (p_machines is null or machine_id = any (p_machines));
  insert into lamp_hourly (machine_id, hour, color_id, supply_id, reason_id, seconds, entries)
  select * from lamp_intervals_hourly(p_from, p_to, p_machines, p_now);
  get diagnostics n = row_count;
  return n;
end $$;

create function state_timeline(p_from timestamptz, p_to timestamptz, p_machines smallint[],
                               p_version bigint default null, p_now timestamptz default now())
returns table (machine_id smallint, s timestamptz, e timestamptz, color_id smallint, supply_id smallint,
               reason_id smallint, state_id smallint, time_class time_class)
language sql stable as $$
  select g.machine_id, g.s, g.e, g.color_id, g.supply_id, g.reason_id, d.state_id, d.time_class
  from machine_segments(p_from, p_to, p_machines, p_now) g
  left join segment_class_asof(p_version) d
    on d.color_id = g.color_id and d.supply_id = g.supply_id and g.s >= d.valid_from and g.s < d.valid_to
  where g.e > g.s
  order by 1, 2
$$;

-- Lost time by reason (stops only), with the share that has no reason yet (reason_id 0).
create function loss_by_reason(p_from timestamptz, p_to timestamptz,
                               p_machine smallint default null, p_version bigint default null)
returns table (reason_id smallint, time_class time_class, seconds double precision, entries bigint)
language sql stable as $$
  select lh.reason_id, d.time_class, sum(lh.seconds), sum(lh.entries)::bigint
  from lamp_hourly lh
  join segment_class_asof(p_version) d
    on d.color_id = lh.color_id and d.supply_id = lh.supply_id and lh.hour >= d.valid_from and lh.hour < d.valid_to
  where lh.hour >= p_from and lh.hour < p_to
    and (p_machine is null or lh.machine_id = p_machine)
    and d.time_class <> 'running'
  group by 1, 2
  order by 3 desc
$$;

-- Failure events in ISO 14224 terms, one row per stop with a failure reason: the input a
-- reliability or predictive-maintenance model needs (what failed, how, when, for how long).
create function failure_events(p_from timestamptz, p_to timestamptz, p_machine smallint default null)
returns table (machine_id smallint, stop_ts timestamptz, stop_end timestamptz, duration_s double precision,
               reason_id smallint, failure_mode text, failure_mechanism text, failure_cause text,
               item text, note text, entered_at timestamptz)
language sql stable as $$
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
$$;
