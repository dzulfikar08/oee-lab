#!/usr/bin/env bash
# WAN cut at one plant: its NATS leaf loses the central network for S seconds while the plant
# keeps running. The plant's own JetStream keeps confirming (the gateway's outbox and the CFX
# queue should stay empty); afterwards the hub's OEE_<SITE>_0..3 source what they missed. Prints how
# far behind the hub was, how long the catch-up took, and whether the plant and the hub agree.
#   tools/wan-cut.sh [site=sg01] [seconds=120]
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a   # NATS logins for the tools (tools/certs.sh)
SITE=${1:-sg01}; S=${2:-120}; UP=$(echo "$SITE" | tr a-z- A-Z_)
LEAF_MON=${LEAF_MON:-http://localhost:8223}   # the plant leaf's monitoring port (sg01: 8223)
leaf() { curl -s "$LEAF_MON/jsz?streams=true" | jq '.account_details[0].stream_detail[] | select(.name | test("^PLANT(_[0-9]+)?$")) | .state.messages' | jq -s add; }
hub() { curl -s 'localhost:8222/jsz?streams=true' | jq --arg s "^OEE_$UP(_[0-9]+)?$" '.account_details[0].stream_detail[] | select(.name | test($s)) | .state.messages' | jq -s add; }
pending() { curl -s 'localhost:8222/jsz?consumers=true' | jq --arg s "OEE_$UP" '[.account_details[0].stream_detail[] | select(.name | test("^" + $s + "(_[0-9]+)?$")) | .consumer_detail[] | select(.name == "ingest-worker") | .num_pending + .num_ack_pending] | add // 0'; }
outbox() { curl -s "localhost:${GATEWAY_PORT:-8082}/stats" 2>/dev/null | jq '.outbox_pending' 2>/dev/null || echo "?"; }

echo "before: plant stream $(leaf), hub $(hub)"
docker network disconnect oee-lab_default "oee-lab-nats-$SITE-1"
max_outbox=0
for ((i = 0; i < S; i += 5)); do
  sleep 5
  o=$(outbox); [[ "$o" =~ ^[0-9]+$ ]] && (( o > max_outbox )) && max_outbox=$o
done
l=$(leaf); h=$(hub)
echo "after ${S}s cut: plant stream $l, hub $h, behind $((l - h)); gateway outbox at most $max_outbox"
docker network connect oee-lab_default "oee-lab-nats-$SITE-1"
t0=$(date +%s%N)
until [ "$(hub)" -ge "$l" ]; do sleep 0.1; done
t1=$(date +%s%N)
until [ "$(pending)" -le 20 ]; do sleep 0.1; done
t2=$(date +%s%N)
sleep 3
echo "hub caught up $(( (t1 - t0) / 1000000 )) ms after the link came back; ingest caught up $(( (t2 - t0) / 1000000 )) ms"
echo "now: plant stream $(leaf), hub $(hub) (equal when nothing was lost or doubled)"
