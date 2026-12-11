#!/usr/bin/env bash
# PostgreSQL failover: the standby becomes the primary. For when the primary's server is lost, or
# for maintenance on it. db and db-2 (profile "replica", db/start.sh) are each other's standby.
#   tools/db-failover.sh            promote the standby, fence the old primary, replay the hub
#   tools/db-failover.sh status     which is the primary, and how far behind the standby is
#   MARGIN=120 (seconds)            how far before the standby's last commit the replay starts
# What it does, in order:
#   1. fences the old primary: stops it if it still runs, and leaves oee.rejoin in its data. When
#      it starts again it rewinds to the new primary's history and follows it (db/start.sh);
#      without the file it would come back as a second primary.
#   2. stops each plant's ingest worker, notes the last commit the standby received, promotes it
#   3. replays each plant's central streams from MARGIN before that commit (reporting-service/
#      src/replay.ts): what the old primary had committed and the standby not yet received is
#      written again. The ingest's writes are idempotent, so what the standby has costs nothing.
#   4. starts the ingest workers. The services find the new primary themselves: their database
#      URLs name both servers, with target_session_attrs=read-write.
# On one Docker host this is all local. With the two on separate servers, step 1 runs on the old
# primary's server (or that server stays off until oee.rejoin is in its data).
set -euo pipefail
cd "$(dirname "$0")/.."
C="docker compose --profile replica"
[ -L "$(dirname "$PWD")/oee-lab" ] && [ -f installed.env ] && C="docker compose --profile replica --project-directory $(dirname "$PWD")/oee-lab"
ts() { date +%H:%M:%S.%3N; }
q() { $C exec -T "$1" psql -U oee -d postgres -Atc "$2" 2>/dev/null; }
role() { case "$(q "$1" 'select pg_is_in_recovery()')" in f) echo primary ;; t) echo standby ;; *) echo down ;; esac; }

status() {
  for s in db db-2; do
    r=$(role "$s"); printf '%-5s %s' "$s" "$r"
    [ "$r" = standby ] && printf ', last commit received %s, %s s ago' \
      "$(q "$s" "select to_char(pg_last_xact_replay_timestamp(), 'HH24:MI:SS.MS')")" \
      "$(q "$s" "select round(extract(epoch from now() - pg_last_xact_replay_timestamp())::numeric, 1)")"
    [ "$r" = primary ] && printf ', standbys: %s' "$(q "$s" "select coalesce(string_agg(application_name || ' ' || state || ' ' || coalesce(pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)), '?') || ' behind', ', '), 'none') from pg_stat_replication")"
    echo
  done
}
[ "${1:-}" = status ] && { status; exit 0; }
[ -z "${1:-}" ] || { sed -n '2,6p' "$0"; exit 2; }

if [ "$(role db-2)" = standby ]; then NEW=db-2; OLD=db
elif [ "$(role db)" = standby ]; then NEW=db; OLD=db-2
else echo "no standby to promote:"; status; exit 1; fi
T0=$(date +%s%N)
echo "$(ts) promote $NEW, fence $OLD (it is $(role "$OLD"))"

$C stop -t 10 "$OLD" >/dev/null 2>&1 || true
$C run --rm --no-deps -T --entrypoint sh "$OLD" -c 'touch "$PGDATA/oee.rejoin"' >/dev/null 2>&1
echo "$(ts) 1. $OLD stopped, marked to rejoin as a standby"

mapfile -t SITES < <($C ps --services --status running | sed -n 's/^ingest-//p')
# stopped at once (-t 1): it is retrying a batch the lost primary never confirmed, and nothing it
# acknowledged is lost (that is what the replay is for)
[ ${#SITES[@]} -eq 0 ] || $C stop -t 1 "${SITES[@]/#/ingest-}" >/dev/null 2>&1 || true
last=$(q "$NEW" "select to_char(pg_last_xact_replay_timestamp() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')")
q "$NEW" "select pg_promote(true, 60)" >/dev/null
until [ "$(role "$NEW")" = primary ]; do sleep 0.2; done
echo "$(ts) 2. ingest stopped (${SITES[*]:-no plants}); $NEW promoted, its last commit received was at $last"

since=$(date -u -d "$last - ${MARGIN:-120} seconds" +%Y-%m-%dT%H:%M:%S.%3NZ)
for s in "${SITES[@]}"; do
  ($C exec -T "reporting-$s" bun src/replay.ts "$since" | tail -1 | sed "s/^/  /") &
done; wait
echo "$(ts) 3. replay set from $since"

# docker start, not compose start: that would start the fenced old primary too, as a dependency
for s in "${SITES[@]}"; do docker start "$($C ps -aq "ingest-$s")" >/dev/null; done
echo "$(ts) 4. ingest started"
printf 'FAILOVER done in %.1f s: %s is the primary. Bring %s back as its standby: %s up -d %s\n' \
  "$(( $(date +%s%N) - T0 ))e-9" "$NEW" "$OLD" "$C" "$OLD"
