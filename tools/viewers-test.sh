#!/usr/bin/env bash
# Many people watching one plant: simulated dashboard viewers (reporting-service/bench/viewers.ts)
# with the shared report cache off, then on. Report viewers refetch their page after rollups
# (at most every 15 s each); floor viewers only hold the event stream. Measures the CPU of the
# database, the plant's reporting service and the dashboard server over the run; the idle
# baseline (same parts, no viewers, 60 s) is printed first.
#   tools/viewers-test.sh [site=sg01] [report viewers=50] [floor viewers=200] [seconds=120]
#   BASE=http://localhost:8789/api tools/viewers-test.sh ld01 ...   # straight to the service
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a   # NATS logins for the tools (tools/certs.sh)
SITE=${1:-sg01}; R=${2:-50}; F=${3:-200}; S=${4:-120}
BASE=${BASE:-http://localhost:8080/api/$SITE}
dc() { docker compose --profile scale "$@"; }
id() { docker inspect -f '{{.Id}}' "$(dc ps -q "$1")"; }
cpu() { awk '/usage_usec/ {print $2}' "/sys/fs/cgroup/system.slice/docker-$(id "$1").scope/cpu.stat"; }
parts=(db "reporting-$SITE" dashboard)
measure() {   # measure <command...>: cores of each part while the command runs
  local -A a; for p in "${parts[@]}"; do a[$p]=$(cpu "$p"); done
  local t0; t0=$(date +%s%N)
  "$@"
  local t1; t1=$(date +%s%N)
  local out="{"
  for p in "${parts[@]}"; do out+="\"$p\": $(python3 -c "print(round(($(cpu "$p") - ${a[$p]}) / (($t1 - $t0) / 1000), 2))"), "; done
  echo "${out%, }}"
}
for mode in off on; do
  REPORT_CACHE=$mode dc up -d --wait --force-recreate "reporting-$SITE" >/dev/null 2>&1
  sleep 30
  [ $mode = off ] && echo "idle cores: $(measure sleep 60)"
  echo "cache $mode cores: $(measure bash -c "cd reporting-service && BUN_CONFIG_MAX_HTTP_REQUESTS=16384 bun bench/viewers.ts $BASE $R $F $S > /tmp/viewers.json")"
  echo "cache $mode viewers: $(cat /tmp/viewers.json)"
done
