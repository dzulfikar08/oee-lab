#!/usr/bin/env bash
# Loses a central server while the plants run, and measures what it cost.
#   tools/failover-test.sh nats     kills the hub server that leads most of sg01's streams
#   tools/failover-test.sh db       kills the PostgreSQL primary (no restart: the server is gone),
#                                   then tools/db-failover.sh; later the old primary rejoins
# While it runs it samples every 0.25 s: the dashboard API (sg01), the sg01 gateway's outbox and the
# ingest's progress (the acknowledged sequence of its consumers on the hub, both plants). Then:
#   - the longest stretch with no write and the API failures;
#   - nats: the killed server is started again; the plants' and the hub's message counts must match
#   - db: every message since the start is written again with the plants cut off from the hub (so
#     nothing new arrives): the rows that adds are rows the failover lost. 0 = nothing lost.
# COMPOSE_PROJECT_NAME picks the stack (a separate one keeps the lab's own data out of it).
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a
C="docker compose --profile replica"
P=${COMPOSE_PROJECT_NAME:-oee-lab}
MODE=${1:?nats | db}
ts() { date +%H:%M:%S; }
MON=(8222 8232 8242); SRV=(nats nats-2 nats-3)
mon_up() { for p in "${MON[@]}"; do [ "$p" = "${SKIP:-}" ] && continue; curl -sf -m 1 "localhost:$p/healthz" >/dev/null && { echo "$p"; return; }; done; }
acked() {   # the ingest's acknowledged sequences, summed over both plants' streams
  curl -s -m 1 "localhost:$1/jsz?consumers=true" | jq '[.account_details[0].stream_detail[]? | select(.name | test("^OEE_(SG01|MX01)(_[0-9]+)?$")) | .consumer_detail[]? | select(.name == "ingest-worker") | .ack_floor.stream_seq] | add // 0'
}
pending() { curl -s -m 1 "localhost:$1/jsz?consumers=true" | jq '[.account_details[0].stream_detail[]? | select(.name | test("^OEE_(SG01|MX01)(_[0-9]+)?$")) | .consumer_detail[]? | select(.name == "ingest-worker") | .num_pending + .num_ack_pending] | add // 0'; }
stored() { curl -s -m 2 "localhost:$1/jsz?streams=true" | jq --arg s "$2" '[.account_details[0].stream_detail[]? | select(.name | test($s)) | .state.messages] | add // 0'; }

sampler() {   # lines: time api_status outbox acked
  while :; do
    m=$(SKIP=${SKIP:-} mon_up)
    printf '%s %s %s %s\n' "$(date +%s%N)" \
      "$(curl -s -m 1 -o /dev/null -w '%{http_code}' localhost:8080/api/sg01/summary)" \
      "$(curl -s -m 1 localhost:8082/ | jq -r '.outbox_pending // "?"' 2>/dev/null)" \
      "$([ -n "$m" ] && acked "$m" || echo ?)"
    sleep 0.25
  done
}
report() {   # <file>
  awk '{ if ($2 != 200) { bad++; if (!s) s = $1; e = $1 } n++
         if ($3 ~ /^[0-9]+$/ && $3 > ob) ob = $3
         if ($4 ~ /^[0-9]+$/) { if (last != "" && $4 > last) { if (t && ($1 - t) / 1e9 > gap) gap = ($1 - t) / 1e9; t = $1 } else if (!t) t = $1; last = $4 } }
       END { printf "  dashboard API: %d of %d probes failed%s\n", bad, n, bad ? sprintf(", over %.1f s", (e - s) / 1e9) : ""
             printf "  ingest: longest stretch without a write %.1f s\n  gateway outbox (sg01): at most %d messages waiting\n", gap, ob }' "$1"
}

T_START=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
F=$(mktemp); sampler > "$F" & SP=$!; trap 'kill $SP 2>/dev/null || true' EXIT
sleep 5

case "$MODE" in
  nats)
    # the server leading most of sg01's central streams
    VICTIM=$(curl -s 'localhost:8222/jsz?streams=true' | jq -r '[.account_details[0].stream_detail[] | select(.name | test("^OEE_SG01")) | .cluster.leader] | group_by(.) | max_by(length)[0]')
    i=0; for n in oee-hub oee-hub-2 oee-hub-3; do [ "$n" = "$VICTIM" ] && break; i=$((i + 1)); done
    SVC=${SRV[$i]}; SKIP=${MON[$i]}
    kill $SP; SKIP=$SKIP sampler >> "$F" & SP=$!   # sample through a surviving server
    echo "$(ts) kill $SVC ($VICTIM leads $(curl -s 'localhost:8222/jsz?streams=true' | jq --arg v "$VICTIM" '[.account_details[0].stream_detail[] | select(.name | test("^OEE_SG01")) | select(.cluster.leader == $v)] | length') of sg01's 5 streams)"
    $C kill "$SVC" >/dev/null 2>&1
    sleep "${DOWN:-60}"
    echo "$(ts) start $SVC again"
    $C start "$SVC" >/dev/null
    sleep 15; kill $SP 2>/dev/null || true
    echo "== while $SVC was down (${DOWN:-60} s) and after"
    report "$F"
    M=$(mon_up)
    echo "  leaders now: $(curl -s "localhost:$M/jsz?streams=true" | jq -c '[.account_details[0].stream_detail[] | select(.name | test("^OEE_SG01")) | .cluster.leader] | group_by(.) | map({(.[0]): length}) | add')"
    for s in sg01 mx01; do
      port=$([ $s = sg01 ] && echo 8223 || echo 8224); S=$(echo $s | tr a-z A-Z)
      p=$(stored $port '^PLANT(_[0-9]+)?$'); t0=$(date +%s)
      until [ "$(stored "$M" "^OEE_${S}(_[0-9]+)?$")" -ge "$p" ] || [ $(( $(date +%s) - t0 )) -gt 120 ]; do sleep 1; done
      echo "  $s: plant stored $p, hub $(stored "$M" "^OEE_${S}(_[0-9]+)?$") (on the restarted server: $(stored "${SKIP}" "^OEE_${S}(_[0-9]+)?$"))"
    done ;;

  db)
    OLD=$($C exec -T db psql -U oee -d postgres -Atc 'select pg_is_in_recovery()' 2>/dev/null | grep -q f && echo db || echo db-2)
    cid=$($C ps -q "$OLD")
    echo "$(ts) kill $OLD, the primary (its server is gone: no restart)"
    docker update --restart=no "$cid" >/dev/null; docker kill "$cid" >/dev/null
    sleep "${REACT:-0}"
    MARGIN=${MARGIN:-120} tools/db-failover.sh | sed 's/^/  /'
    sleep 30; kill $SP 2>/dev/null || true
    echo "== the failover"
    report "$F"
    echo "$(ts) $OLD rejoins as the standby"
    docker update --restart=unless-stopped "$cid" >/dev/null
    t0=$(date +%s); $C up -d "$OLD" >/dev/null 2>&1
    until [[ "$(tools/db-failover.sh status)" =~ (^|$'\n')"$OLD"\ +standby,\ last\ commit\ received\ [0-9] ]]; do sleep 1; [ $(( $(date +%s) - t0 )) -gt 600 ] && break; done
    echo "  in $(( $(date +%s) - t0 )) s: $($C logs "$OLD" 2>&1 | grep -E 'start.sh: (pg_rewind failed|was the primary|copying)' | tail -1 | sed 's/.*start.sh: //')"
    tools/db-failover.sh status | sed 's/^/  /'
    echo "$(ts) check: the plants cut off from the hub, every message since $T_START written again"
    for s in sg01 mx01; do docker network disconnect "${P}_default" "$P-nats-$s-1"; done
    M=$(mon_up); until [ "$(pending "$M")" -eq 0 ]; do sleep 1; done
    for s in sg01 mx01; do $C stop -t 10 "ingest-$s" >/dev/null 2>&1; $C exec -T "reporting-$s" bun src/replay.ts "$T_START" | tail -1 | sed 's/^/  /'; done
    for s in sg01 mx01; do ($C exec -T "reporting-$s" bun bench/committed.ts | sed 's/^/  /') & done
    sleep 1; for s in sg01 mx01; do docker start "$($C ps -aq "ingest-$s")" >/dev/null; done
    wait $(jobs -p | grep -v "^$SP$") 2>/dev/null || true
    for s in sg01 mx01; do docker network connect "${P}_default" "$P-nats-$s-1"; done
    echo "  (new_rows: rows the failover had lost; 0 = nothing lost)" ;;
esac
