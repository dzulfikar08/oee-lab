#!/usr/bin/env bash
# NATS JetStream against RabbitMQ Streams on the same laptop, same client language (Rust), same
# workload (tools/broker-bench): K streams, publishers waiting for confirms, consumers
# acknowledging cumulatively; and MQTT intake into each with the same MQTT client
# (machine-app/tools/mqtt-intake.ts). Starts a throwaway RabbitMQ with the stream and MQTT
# plugins next to the lab (the lab's own RabbitMQ is not touched) and removes it afterwards.
#   tools/broker-compare.sh [N=1000000]
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a   # NATS logins for the tools (tools/certs.sh)
N=${1:-1000000}
tmp=$(mktemp -d)
chmod 755 "$tmp"   # RabbitMQ in the container runs as its own user and must read the mounted files
trap 'docker rm -f rmqbench broker-bench-run >/dev/null 2>&1; rm -rf "$tmp"' EXIT
echo "starting a throwaway RabbitMQ"; echo '[rabbitmq_management,rabbitmq_stream,rabbitmq_mqtt].' > "$tmp/enabled_plugins"
printf 'stream.advertised_host = rmqbench\ndefault_user = oee\ndefault_pass = oee\nloopback_users = none\n' > "$tmp/bench.conf"
docker rm -f rmqbench >/dev/null 2>&1 || true
docker run -d --name rmqbench --hostname rmqbench --network oee-lab_default -p 127.0.0.1:1884:1883 -p 127.0.0.1:15673:15672 \
  -v "$tmp/enabled_plugins:/etc/rabbitmq/enabled_plugins:ro" -v "$tmp/bench.conf:/etc/rabbitmq/conf.d/90-bench.conf:ro" \
  rabbitmq:4.2-management-alpine >/dev/null
for i in $(seq 60); do docker exec -u rabbitmq rmqbench rabbitmq-diagnostics -q check_port_connectivity >/dev/null 2>&1 && break; sleep 2; done
docker exec -u rabbitmq rmqbench rabbitmq-diagnostics -q check_port_connectivity >/dev/null || { docker logs --tail 20 rmqbench; exit 1; }
for i in $(seq 60); do curl -sf -u oee:oee localhost:15673/api/overview >/dev/null && break; sleep 1; done
curl -sf -u oee:oee -H 'content-type: application/json' -X PUT localhost:15673/api/queues/%2F/mqtt-ingest \
  -d '{"durable":true,"arguments":{"x-queue-type":"stream"}}' >/dev/null
curl -sf -u oee:oee -H 'content-type: application/json' -X POST localhost:15673/api/bindings/%2F/e/amq.topic/q/mqtt-ingest \
  -d '{"routing_key":"oee.v1.#"}' >/dev/null

# glibc of the image the benchmark runs in
echo "building the benchmark"
docker run --rm -v "$PWD/tools/broker-bench:/src" -w /src -e CARGO_TARGET_DIR=/src/target-docker rust:1-slim-bookworm cargo build --release -q
cpu() { awk '/usage_usec/ {print $2}' "/sys/fs/cgroup/system.slice/docker-$1.scope/cpu.stat"; }
nats=$(docker inspect -f '{{.Id}}' "$(docker compose ps -q nats)"); rabbit=$(docker inspect -f '{{.Id}}' rmqbench)
for k in 1 4; do for b in nats rabbit; do
  id=$nats; [ "$b" = rabbit ] && id=$rabbit
  c0=$(cpu "$id"); t0=$(date +%s%N)
  out=$(timeout 300 docker run --rm --name broker-bench-run --network oee-lab_default -v "$PWD/tools/broker-bench/target-docker/release/broker-bench:/b:ro" debian:bookworm-slim /b "$b" "$k" "$N" 200 | tail -1)
  t1=$(date +%s%N); c1=$(cpu "$id")
  echo "$out" | jq -c --argjson c "$(( c1 - c0 ))" --argjson us "$(( (t1 - t0) / 1000 ))" '. + {broker_cores: ($c / $us * 100 | round / 100)}'
done; done

# MQTT intake, nothing consuming (the lab's ingest is paused for the NATS run)
docker compose stop ingest-sg01 >/dev/null
(cd machine-app && MQTT_URL=mqtt://localhost:1883 bun tools/mqtt-intake.ts 100000 && MQTT_URL=mqtt://oee:oee@localhost:1884 bun tools/mqtt-intake.ts 100000)
docker compose start ingest-sg01 >/dev/null
