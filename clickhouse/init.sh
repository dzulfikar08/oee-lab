#!/bin/bash
# ClickHouse beside PostgreSQL, for long-range and cross-plant analytics. Raw events of every
# plant arrive from the stream (each plant's ingest-worker has a ClickHouse sink) into shared
# tables with a site column. Master data, definitions and the calendar stay in each plant's
# PostgreSQL database; its reporting service creates a ClickHouse database oee_<site> that reads
# them live (reporting-service/src/clickhouse.ts).
set -euo pipefail
clickhouse client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" --multiquery <<SQL
CREATE DATABASE IF NOT EXISTS oee;

-- Raw events: same keys as PostgreSQL's primary keys, with the site first (IDs are per plant
-- database), so redeliveries collapse on merge.
CREATE TABLE IF NOT EXISTS oee.lamp_event (
  site LowCardinality(String), machine_id UInt16, ts DateTime64(6, 'UTC'), seq Int64, color_id UInt8, product_id Nullable(UInt16)
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (site, machine_id, ts, seq);

CREATE TABLE IF NOT EXISTS oee.part_count (
  site LowCardinality(String), machine_id UInt16, ts DateTime64(6, 'UTC'), seq Int64, product_id UInt16,
  window_s UInt32, good UInt32, reject UInt32, rework UInt32
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (site, machine_id, ts, seq);

CREATE TABLE IF NOT EXISTS oee.power_event (
  site LowCardinality(String), feeder_id UInt16, ts DateTime64(6, 'UTC'), seq Int64, supply_id UInt8, voltage_v Nullable(Float32)
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (site, feeder_id, ts, seq);
SQL
