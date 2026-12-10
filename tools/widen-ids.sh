#!/usr/bin/env bash
# Moves a running lab to integer ids (reporting-service migration 014) without losing an event.
#   tools/widen-ids.sh [sites="sg01 mx01"]     # every plant that writes to the shared ClickHouse
# The plants' ingest workers stop first (their events wait in the streams). ClickHouse (once):
# its raw tables have the id in the sort key, which it cannot retype in place, so each is copied
# into a new table and swapped in. Then per plant: the reporting service stops, tools/widen-ids.sql
# rebuilds the raw hypertables if they have compressed chunks, the reporting service starts
# (applies 014 and refills the part count aggregate) and the ingest worker catches up.
set -euo pipefail
cd "$(dirname "$0")/.."
SITES=${1:-sg01 mx01}
docker compose stop $(for s in $SITES; do echo "ingest-$s"; done)
ch() { docker compose exec -T clickhouse clickhouse client --user oee --password "${CLICKHOUSE_PASSWORD:-oee}" --query "$1"; }

if docker compose ps --status running --services | grep -qx clickhouse; then
  for t in lamp_event part_count power_event; do
    col=$([ $t = power_event ] && echo feeder_id || echo machine_id)
    [ "$(ch "SELECT type FROM system.columns WHERE database = 'oee' AND table = '$t' AND name = '$col'")" = UInt32 ] && continue
    ddl=$(ch "SHOW CREATE TABLE oee.$t FORMAT TSVRaw" | sed -e "s/^CREATE TABLE oee\.$t\b/CREATE TABLE oee.${t}_wide/" \
          -e 's/\(`\(machine_id\|feeder_id\|product_id\)` \(Nullable(\)\?\)UInt16/\1UInt32/')
    ch "DROP TABLE IF EXISTS oee.${t}_wide"
    ch "$ddl"
    ch "INSERT INTO oee.${t}_wide SELECT * FROM oee.$t"
    ch "EXCHANGE TABLES oee.$t AND oee.${t}_wide"
    ch "DROP TABLE oee.${t}_wide"
    echo "clickhouse oee.$t: $(ch "SELECT count() FROM oee.$t") rows, ids UInt32"
  done
fi

for site in $SITES; do
  db=oee_${site//-/_}
  echo "== $site"
  docker compose stop "reporting-$site"
  start=$(date +%s)
  docker compose exec -T db psql -U oee -d "$db" -v ON_ERROR_STOP=1 -f - < tools/widen-ids.sql
  echo "rebuilt in $(( $(date +%s) - start )) s"
  docker compose up -d --wait "reporting-$site"
  docker compose up -d "ingest-$site"
  docker compose exec -T db psql -U oee -d "$db" -At -c \
    "select string_agg(table_name || '.' || column_name || ' ' || data_type, ', ' order by table_name, column_name)
     from information_schema.columns where table_schema = 'public' and column_name in ('machine_id', 'feeder_id')
       and table_name in ('machine_product', 'lamp_event', 'part_count', 'lamp_hourly', 'power_event', 'stop_reason')"
done
