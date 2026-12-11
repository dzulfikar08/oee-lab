#!/usr/bin/env bash
# Outbox replay: the gateway comes back to N messages waiting on disk (a long broker or network
# outage), publishes them to JetStream, and the ingest writes them. Prints how long until the
# outbox is empty (every message stored and confirmed by JetStream) and until the ingest has
# caught up, with the CPU of the gateway, the plant's NATS (leaf) and the hub while the outbox
# empties. The path: gateway -> plant streams PLANT_0..3 (leaf) -> hub OEE_SG01_0..3 (sourced) -> ingest.
#   tools/outbox-replay.sh [N=200000]
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a   # NATS logins for the tools (tools/certs.sh)
N=${1:-200000}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

docker compose stop gateway-sg01 >/dev/null 2>&1
gw=$(docker compose ps -a -q gateway-sg01)
for f in outbox.db outbox.db-wal outbox.db-shm; do docker cp "$gw:/data/$f" "$tmp/$f" 2>/dev/null || true; done
bun tools/outbox-fill.ts "$tmp/outbox.db" "$N"
# the fill closes the database, which folds the WAL into it; the old WAL must not stay behind
vol=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$gw")
docker run --rm --entrypoint sh -v "$vol:/data" -v "$tmp:/src:ro" debian:bookworm-slim \
  -c 'rm -f /data/outbox.db-wal /data/outbox.db-shm && cp /src/outbox.db /data/outbox.db'

cpu() { awk '/usage_usec/ {print $2}' "/sys/fs/cgroup/system.slice/docker-$1.scope/cpu.stat"; }
nats=$(docker inspect -f '{{.Id}}' "$(docker compose ps -q nats)")          # the hub
leaf=$(docker inspect -f '{{.Id}}' "$(docker compose ps -q nats-sg01)")    # the plant's NATS
gwid=$(docker inspect -f '{{.Id}}' "$gw")

pending() { curl -s 'localhost:8222/jsz?consumers=true' | jq '[.account_details[0].stream_detail[] | select(.name | test("^OEE_SG01(_[0-9]+)?$"))
  | .consumer_detail[] | select(.name == "ingest-worker") | .num_pending + .num_ack_pending] | add // 0'; }
docker compose start gateway-sg01 >/dev/null 2>&1
t0=$(date +%s%N)
until curl -sf localhost:8082/ >/dev/null; do sleep 0.02; done
n0=$(cpu "$nats"); l0=$(cpu "$leaf"); g0=$(cpu "$gwid"); c0=$(date +%s%N)
until [ "$(curl -s localhost:8082/ | jq .outbox_pending)" -le 50 ]; do sleep 0.02; done
t1=$(date +%s%N)
n1=$(cpu "$nats"); l1=$(cpu "$leaf"); g1=$(cpu "$gwid")
# NO_INGEST=1: the ingest is stopped; time the gateway alone
[ "${NO_INGEST:-}" ] || until [ "$(pending)" -le 50 ]; do sleep 0.02; done
t2=$(date +%s%N)
jq -n --argjson n "$N" --argjson s1 "$(( (t1 - t0) / 1000000 ))" --argjson s2 "$(( (t2 - t0) / 1000000 ))" \
  --argjson nats "$(( n1 - n0 ))" --argjson leaf "$(( l1 - l0 ))" --argjson gw "$(( g1 - g0 ))" --argjson cs "$(( (t1 - c0) / 1000 ))" \
  '{messages: $n, outbox_empty_s: ($s1/1000), stored_per_s: ($n / $s1 * 1000 | round),
    ingest_caught_up_s: ($s2/1000), end_to_end_per_s: ($n / $s2 * 1000 | round),
    gateway_cores: ($gw / $cs * 100 | round / 100), leaf_cores: ($leaf / $cs * 100 | round / 100), hub_cores: ($nats / $cs * 100 | round / 100)}'
