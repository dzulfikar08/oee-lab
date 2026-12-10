#!/usr/bin/env bash
# Copies the raw events each plant's PostgreSQL database already has into ClickHouse's shared
# tables, with the plant's site (history from before the sinks ran). Safe to repeat: ClickHouse's
# tables collapse duplicates on the same keys as PostgreSQL's.
#   tools/clickhouse-backfill.sh [sites="sg01 mx01"]
#   SINCE=2026-11-01 tools/clickhouse-backfill.sh     # only events from then on
set -euo pipefail
cd "$(dirname "$0")/.."
PGPW=${POSTGRES_PASSWORD:-oee}
q() { docker compose exec -T clickhouse clickhouse client --user oee --password "${CLICKHOUSE_PASSWORD:-oee}" --query "$1"; }
for site in ${1:-sg01 mx01}; do
  src() { echo "postgresql('db:5432', 'oee_${site//-/_}', '$1', 'oee', '$PGPW')${SINCE:+ WHERE ts >= '$SINCE'}"; }
  echo "$site"
  time q "INSERT INTO oee.lamp_event SELECT '$site', machine_id, ts, seq, color_id, product_id FROM $(src lamp_event)"
  time q "INSERT INTO oee.part_count SELECT '$site', machine_id, ts, seq, product_id, window_s, good, reject, rework FROM $(src part_count)"
  time q "INSERT INTO oee.power_event SELECT '$site', feeder_id, ts, seq, supply_id, voltage_v FROM $(src power_event)"
done
q "OPTIMIZE TABLE oee.lamp_event FINAL"; q "OPTIMIZE TABLE oee.part_count FINAL"; q "OPTIMIZE TABLE oee.power_event FINAL"
q "SELECT site, 'lamp_event', count() FROM oee.lamp_event GROUP BY site UNION ALL SELECT site, 'part_count', count() FROM oee.part_count GROUP BY site
   UNION ALL SELECT site, 'power_event', count() FROM oee.power_event GROUP BY site ORDER BY 1, 2"
