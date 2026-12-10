#!/usr/bin/env bash
# Copies the raw events PostgreSQL already has into ClickHouse (history from before the sink ran).
# Safe to repeat: ClickHouse's tables collapse duplicates on the same keys as PostgreSQL's.
#   tools/clickhouse-backfill.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PGPW=${POSTGRES_PASSWORD:-oee}
q() { docker compose exec -T clickhouse clickhouse client --user oee --password "${CLICKHOUSE_PASSWORD:-oee}" --query "$1"; }
src() { echo "postgresql('db:5432', 'oee', '$1', 'oee', '$PGPW')"; }
time q "INSERT INTO oee.lamp_event SELECT machine_id, ts, seq, color_id, product_id FROM $(src lamp_event)"
time q "INSERT INTO oee.part_count SELECT machine_id, ts, seq, product_id, window_s, good, reject, rework FROM $(src part_count)"
time q "INSERT INTO oee.power_event SELECT feeder_id, ts, seq, supply_id, voltage_v FROM $(src power_event)"
q "OPTIMIZE TABLE oee.lamp_event FINAL"; q "OPTIMIZE TABLE oee.part_count FINAL"; q "OPTIMIZE TABLE oee.power_event FINAL"
q "SELECT 'lamp_event', count() FROM oee.lamp_event UNION ALL SELECT 'part_count', count() FROM oee.part_count UNION ALL SELECT 'power_event', count() FROM oee.power_event"
