#!/usr/bin/env bash
# Backlog drain for several writer counts: stop the ingest, queue N messages in JetStream,
# start it with WRITERS=w, time the drain and measure the CPU (in cores, from cgroup v2) the
# ingest, the reporting service, NATS and the database used during it.
#   tools/drain-bench.sh 200000 "1 2 4 8"                   # Rust ingest worker (default)
#   INGEST=service tools/drain-bench.sh 200000 "1 2 4 8"    # ingest in the reporting service
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a   # NATS logins for the tools (tools/certs.sh)
N=${1:-200000}; WS=${2:-"1 2 4 8"}
id() { docker inspect -f '{{.Id}}' "$1"; }
for w in $WS; do
  if [ "${INGEST:-external}" = external ]; then
    docker compose up -d reporting-sg01 >/dev/null 2>&1   # in INGEST=external mode
    docker compose stop ingest-sg01 >/dev/null 2>&1
    (cd reporting-service && bun bench/drain.ts publish "$N") >&2
    WRITERS=$w docker compose up -d ingest-sg01 >/dev/null 2>&1
    export CPU_CONTAINERS="db=$(id oee-lab-db-1) nats=$(id oee-lab-nats-1) worker=$(id oee-lab-ingest-sg01-1) service=$(id oee-lab-reporting-sg01-1)"
  else
    docker compose stop reporting-sg01 ingest-sg01 >/dev/null 2>&1
    (cd reporting-service && bun bench/drain.ts publish "$N") >&2
    WRITERS=$w INGEST=service docker compose up -d reporting-sg01 >/dev/null 2>&1
    export CPU_CONTAINERS="db=$(id oee-lab-db-1) nats=$(id oee-lab-nats-1) service=$(id oee-lab-reporting-sg01-1)"
  fi
  echo "writers=$w $(cd reporting-service && bun bench/drain.ts wait)"
done
