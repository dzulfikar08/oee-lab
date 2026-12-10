#!/usr/bin/env bash
# Backlog drain for several writer counts: stop the reporting service, queue N messages in
# JetStream, start it with WRITERS=w, time the drain and measure the CPU (in cores, from
# cgroup v2) the service and the database used during it.
#   tools/drain-bench.sh 200000 "1 2 4 8"
set -euo pipefail
cd "$(dirname "$0")/.."
N=${1:-200000}; WS=${2:-"1 2 4 8"}
for w in $WS; do
  docker compose stop reporting >/dev/null 2>&1
  (cd reporting-service && bun bench/drain.ts publish "$N") >&2
  WRITERS=$w docker compose up -d reporting >/dev/null 2>&1
  export CPU_CONTAINERS="db=$(docker inspect -f '{{.Id}}' oee-lab-db-1) service=$(docker inspect -f '{{.Id}}' oee-lab-reporting-1)"
  echo "writers=$w $(cd reporting-service && bun bench/drain.ts wait)"
done
