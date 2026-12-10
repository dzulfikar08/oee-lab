-- OEE lab schema. Owned by the reporting service.
-- Layers:
--   master data + definitions  plain PostgreSQL tables (small, relational)
--   raw events                 TimescaleDB hypertables, append-only
--   hourly rollups             hypertable (lamp seconds) + continuous aggregate (part counts)
--   reporting                  plain SQL functions over the rollups; one OEE formula

create extension if not exists timescaledb;

-- ============================================================ master data
create table plant (
  id           smallint primary key,
  code         text not null unique,
  timezone     text not null,
  day_start    interval not null,          -- production day starts at this local time
  shift_hours  int not null check (24 % shift_hours = 0)
);

create table area (
  id        smallserial primary key,
  plant_id  smallint not null references plant,
  code      text not null,
  unique (plant_id, code)
);

create table line (
  id       smallserial primary key,
  area_id  smallint not null references area,
  code     text not null,
  unique (area_id, code)
);

create table machine (
  id       smallserial primary key,
  line_id  smallint not null references line,
  code     text not null unique,            -- asset code used on the wire; never stored in events
  name     text not null
);

create table product (
  id    smallserial primary key,
  code  text not null unique,
  name  text not null
);

-- Ideal cycle time per machine and product: what Performance is measured against.
create table machine_product (
  machine_id     smallint not null references machine,
  product_id     smallint not null references product,
  ideal_cycle_s  numeric(8,2) not null check (ideal_cycle_s > 0),
  primary key (machine_id, product_id)
);

-- Raw lamp colours as the hardware knows them. No business meaning here.
create table lamp_color (
  id    smallint primary key,
  code  text not null unique,
  hex   text not null
);

-- Business states. What a colour means is decided by color_state_map, per period.
create table machine_state (
  id    smallint primary key,
  code  text not null unique,
  name  text not null
);

-- How a state counts in OEE. Fixed by the formula, so an enum, not a table.
--   running         counts as run time
--   unplanned_stop  inside planned production time, an Availability loss
--   planned_stop    outside planned production time (no order, planned maintenance, ...)
create type time_class as enum ('running', 'unplanned_stop', 'planned_stop');

-- ============================================================ definitions (versioned, append-only)
-- Every change is one new row. A row is valid from valid_from (event time) until the
-- next row for the same key. "version" is one sequence over both tables, so
-- "definitions as of version N" means: only rows with version <= N exist.
-- That makes every report reproducible for any version, including backdated changes.
create sequence definition_version_seq;

create table color_state_map (
  version      bigint primary key default nextval('definition_version_seq'),
  color_id     smallint not null references lamp_color,
  state_id     smallint not null references machine_state,
  valid_from   timestamptz not null check (extract(epoch from valid_from)::numeric % 3600 = 0),
  recorded_at  timestamptz not null default now(),
  recorded_by  text not null,
  reason       text not null
);
create index on color_state_map (color_id, valid_from);

create table state_oee_rule (
  version      bigint primary key default nextval('definition_version_seq'),
  state_id     smallint not null references machine_state,
  time_class   time_class not null,
  valid_from   timestamptz not null check (extract(epoch from valid_from)::numeric % 3600 = 0),
  recorded_at  timestamptz not null default now(),
  recorded_by  text not null,
  reason       text not null
);
create index on state_oee_rule (state_id, valid_from);

create function forbid_update_delete() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only: add a new row instead', tg_table_name;
end $$;

create trigger color_state_map_append_only before update or delete on color_state_map
  for each row execute function forbid_update_delete();
create trigger state_oee_rule_append_only before update or delete on state_oee_rule
  for each row execute function forbid_update_delete();

-- ============================================================ raw events (TimescaleDB)
-- One row per lamp change. Key (machine_id, ts, seq) makes ingestion idempotent.
-- No foreign keys on the raw hypertables: the ingest resolves every code against
-- master data before writing, and FK checks cost 3x insert throughput (measured,
-- see the README). Master data rows are never deleted.
create table lamp_event (
  machine_id   smallint not null,
  ts           timestamptz not null,
  seq          bigint not null,
  color_id     smallint not null,
  product_id   smallint,
  received_at  timestamptz not null default now(),
  primary key (machine_id, ts, seq)
);
select create_hypertable('lamp_event', by_range('ts', interval '7 days'));
alter table lamp_event set (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'machine_id',
  timescaledb.compress_orderby = 'ts desc, seq desc'
);
select add_compression_policy('lamp_event', interval '14 days');

-- Part counts: parts made in the window [ts, ts + window_s). Edges align windows to
-- the wall clock so a window never crosses an hour.
create table part_count (
  machine_id   smallint not null,
  ts           timestamptz not null,
  seq          bigint not null,
  product_id   smallint not null,
  window_s     int not null check (window_s between 1 and 3600),
  good         int not null check (good >= 0),
  reject       int not null check (reject >= 0),
  received_at  timestamptz not null default now(),
  primary key (machine_id, ts, seq)
);
select create_hypertable('part_count', by_range('ts', interval '7 days'));
alter table part_count set (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'machine_id',
  timescaledb.compress_orderby = 'ts desc, seq desc'
);
select add_compression_policy('part_count', interval '14 days');

-- Raw events are facts. Nobody edits them; corrections are new events or new definitions.
create trigger lamp_event_append_only before update or delete on lamp_event
  for each row execute function forbid_update_delete();
create trigger part_count_append_only before update or delete on part_count
  for each row execute function forbid_update_delete();

-- ============================================================ hourly rollups
-- Part counts: a plain SUM, so a continuous aggregate fits.
-- materialized_only = true: the service refreshes the open hour right after each
-- lamp rollup. Real-time aggregation was tried and dropped: with constant time
-- parameters the planner chose a sequential scan that evaluated cagg_watermark()
-- once per row, which made a 30-day report 14x slower (2.3 s instead of 170 ms).
create materialized view part_count_hourly
with (timescaledb.continuous, timescaledb.materialized_only = true) as
select machine_id, product_id, time_bucket('1 hour', ts) as hour,
       sum(good)::bigint as good, sum(reject)::bigint as reject
from part_count
group by machine_id, product_id, time_bucket('1 hour', ts)
with no data;

select add_continuous_aggregate_policy('part_count_hourly',
  start_offset => interval '35 days', end_offset => interval '1 hour',
  schedule_interval => interval '5 minutes');

-- Lamp time per machine, hour and colour. Durations need the *next* event (a window
-- function), which continuous aggregates cannot do, so this is refreshed by
-- refresh_lamp_rollup() from a dirty list the ingest writes in the same transaction.
-- It stores colours, not states: definitions are applied when reading, so a
-- definition change never needs a rebuild.
create table lamp_hourly (
  machine_id  smallint not null,
  hour        timestamptz not null,
  color_id    smallint not null,
  seconds     double precision not null,
  entries     int not null,               -- how many times the lamp turned this colour in this hour
  primary key (machine_id, hour, color_id)
);
select create_hypertable('lamp_hourly', by_range('hour', interval '30 days'));
-- Compressed after a week: 6.5x smaller (211 MB -> 32 MB for 6 months x 200 machines).
-- Late events still work: the refresh writes into compressed chunks.
alter table lamp_hourly set (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'machine_id',
  timescaledb.compress_orderby = 'hour desc, color_id'
);
select add_compression_policy('lamp_hourly', interval '7 days');

create table rollup_dirty (
  machine_id  smallint not null,
  hour        timestamptz not null,
  primary key (machine_id, hour)
);

-- ============================================================ calendar (plain table, also a Power BI / Grafana date dimension)
create table calendar_hour (
  hour             timestamptz primary key,
  production_date  date not null,
  shift_no         smallint not null,
  shift_start      timestamptz not null,
  day_start        timestamptz not null,
  week_start       timestamptz not null
);
