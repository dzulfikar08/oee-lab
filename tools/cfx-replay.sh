#!/usr/bin/env bash
# CFX replay: the cfx-adapter comes back to N messages waiting in RabbitMQ (a long outage of the
# adapter or of NATS), maps them, publishes them to JetStream, and the ingest writes them.
# Prints how long until the queue is empty (every delivery accepted after JetStream confirmed
# it) and until the ingest has caught up, with the CPU of the adapter, RabbitMQ and NATS.
#   tools/cfx-replay.sh [N=200000]
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a   # NATS logins for the tools (tools/certs.sh)
N=${1:-200000}

docker compose stop cfx-adapter-sg01 >/dev/null
(cd machine-app && bun tools/cfx-fill.ts "$N")

cpu() { awk '/usage_usec/ {print $2}' "/sys/fs/cgroup/system.slice/docker-$1.scope/cpu.stat"; }
id() { docker inspect -f '{{.Id}}' "$(docker compose ps -a -q "$1")"; }
ad=$(id cfx-adapter-sg01); rb=$(id rabbitmq-sg01); nt=$(id nats)
queued() { docker compose exec -T rabbitmq-sg01 rabbitmqctl list_queues -q name messages 2>/dev/null | awk -v q="${CFX_QUEUE:-oee-cfx}" '$1 == q {print $2}'; }
pending() { curl -s 'localhost:8222/jsz?consumers=true' | jq '[.account_details[0].stream_detail[] | select(.name | test("^OEE_SG01(_[0-9]+)?$"))
  | .consumer_detail[] | select(.name == "ingest-worker") | .num_pending + .num_ack_pending] | add // 0'; }
echo "queued in RabbitMQ: $(queued)"

docker compose start cfx-adapter-sg01 >/dev/null
t0=$(date +%s%N)
a0=$(cpu "$ad"); r0=$(cpu "$rb"); n0=$(cpu "$nt")
# rabbitmqctl takes ~0.5 s per call: the times below are good to about that
until [ "$(queued)" -le 50 ]; do sleep 0.1; done
t1=$(date +%s%N)
a1=$(cpu "$ad"); r1=$(cpu "$rb"); n1=$(cpu "$nt")
until [ "$(pending)" -le 50 ]; do sleep 0.02; done
t2=$(date +%s%N)
us=$(( (t1 - t0) / 1000 ))
jq -n --argjson n "$N" --argjson s1 "$(( (t1 - t0) / 1000000 ))" --argjson s2 "$(( (t2 - t0) / 1000000 ))" \
  --argjson a "$(( a1 - a0 ))" --argjson r "$(( r1 - r0 ))" --argjson nt "$(( n1 - n0 ))" --argjson us "$us" \
  '{messages: $n, queue_empty_s: ($s1/1000), per_s: ($n / $s1 * 1000 | round),
    ingest_caught_up_s: ($s2/1000), end_to_end_per_s: ($n / $s2 * 1000 | round),
    adapter_cores: ($a / $us * 100 | round / 100), rabbitmq_cores: ($r / $us * 100 | round / 100), nats_cores: ($nt / $us * 100 | round / 100)}'
