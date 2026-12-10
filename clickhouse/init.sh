#!/bin/bash
# ClickHouse beside PostgreSQL, for long-range analytics. Raw events arrive from the stream
# (ingest-worker's ClickHouse sink); master data and definitions are read live from PostgreSQL.
set -euo pipefail
PG="'db:5432', 'oee', '%s', 'oee', '${PG_PASSWORD}'"
pg() { printf "$PG" "$1"; }
clickhouse client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" --multiquery <<SQL
CREATE DATABASE IF NOT EXISTS oee;

-- Raw events: same keys as PostgreSQL's primary keys, so redeliveries collapse on merge.
CREATE TABLE IF NOT EXISTS oee.lamp_event (
  machine_id UInt16, ts DateTime64(6, 'UTC'), seq Int64, color_id UInt8, product_id Nullable(UInt16)
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (machine_id, ts, seq);

CREATE TABLE IF NOT EXISTS oee.part_count (
  machine_id UInt16, ts DateTime64(6, 'UTC'), seq Int64, product_id UInt16,
  window_s UInt32, good UInt32, reject UInt32, rework UInt32
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (machine_id, ts, seq);

CREATE TABLE IF NOT EXISTS oee.power_event (
  feeder_id UInt16, ts DateTime64(6, 'UTC'), seq Int64, supply_id UInt8, voltage_v Nullable(Float32)
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (feeder_id, ts, seq);

-- Live from PostgreSQL: small tables, read on every query, so a new definition counts at once.
CREATE TABLE IF NOT EXISTS oee.pg_machine (id Int16, feeder_id Nullable(Int16)) ENGINE = PostgreSQL($(pg machine));
CREATE TABLE IF NOT EXISTS oee.pg_machine_product (machine_id Int16, product_id Int16, ideal_cycle_s Decimal(8, 2))
  ENGINE = PostgreSQL($(pg machine_product));
CREATE TABLE IF NOT EXISTS oee.pg_feeder_chain (leaf Int16, member Int16, depth Int32) ENGINE = PostgreSQL($(pg ch_feeder_chain));
CREATE TABLE IF NOT EXISTS oee.pg_plant (stale_s Int32) ENGINE = PostgreSQL($(pg ch_plant));
CREATE TABLE IF NOT EXISTS oee.pg_segment_class (
  version Int64, color_id Int16, supply_id Int16, time_class String, valid_from DateTime('UTC'), valid_to DateTime('UTC')
) ENGINE = PostgreSQL($(pg ch_segment_class));

-- The plant calendar (hour -> shift, production day, week), 40k rows: cached, reloaded hourly.
CREATE DICTIONARY IF NOT EXISTS oee.calendar (
  hour DateTime('UTC'), shift_start DateTime('UTC'), day_start DateTime('UTC'), week_start DateTime('UTC')
) PRIMARY KEY hour
  SOURCE(POSTGRESQL(host 'db' port 5432 user 'oee' password '${PG_PASSWORD}' db 'oee' table 'calendar_hour'))
  LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 3600 MAX 7200);
SQL
