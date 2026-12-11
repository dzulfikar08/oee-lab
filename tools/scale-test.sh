#!/usr/bin/env bash
# Scale test: one synthetic plant of N machines at realistic rates (about 0.072 messages/s per
# machine) through its own NATS leaf, the hub, its ingest worker and its database, for S seconds.
# Measures the steady-state cost over the last S-60 seconds: CPU of each part (cgroup v2), the
# rollup refresh times, and whether the ingest keeps up. The plant only grows (the register is
# insert-only): run with increasing N.
#   tools/scale-test.sh 2000 300
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a   # NATS logins for the tools (tools/certs.sh)
N=${1:-2000}; S=${2:-300}
(cd contract && bun tools/gen-load-plant.ts "$N" ld01 >/dev/null)
docker compose --profile scale up -d nats-ld01 >/dev/null 2>&1
docker compose --profile scale up -d --force-recreate reporting-ld01 ingest-ld01 >/dev/null 2>&1   # loads the register, fresh stats
id() { docker inspect -f '{{.Id}}' "$(docker compose --profile scale ps -q "$1")"; }
cpu() { awk '/usage_usec/ {print $2}' "/sys/fs/cgroup/system.slice/docker-$1.scope/cpu.stat"; }
declare -A C; for s in db nats nats-ld01 ingest-ld01 reporting-ld01; do C[$s]=$(id "$s"); done
stats() { curl -s localhost:8789/api/ingest/stats; }

# Baseline: the database without this plant's load (the other plants keep running).
b0=$(cpu "${C[db]}"); sleep 30; b1=$(cpu "${C[db]}")
base=$(python3 -c "print(round(($b1 - $b0) / 30e6, 2))")

(cd reporting-service && SITE=ld01 NATS_URL=nats://localhost:4225 bun bench/plant-load.ts "$S" > /tmp/plant-load.json) &
load=$!
sleep 60
declare -A A; for s in "${!C[@]}"; do A[$s]=$(cpu "${C[$s]}"); done
r0=$(stats | jq '.rollups'); t0=$(date +%s%N)
wait $load
t1=$(date +%s%N); r1=$(stats | jq '.rollups')
declare -A B; for s in "${!C[@]}"; do B[$s]=$(cpu "${C[$s]}"); done
us=$(( (t1 - t0) / 1000 ))
sleep 5
st=$(stats)
pending=$(curl -s 'localhost:8222/jsz?consumers=true' | jq '[.account_details[0].stream_detail[] | select(.name | test("^OEE_LD01(_[0-9]+)?$")) | .consumer_detail[] | select(.name == "ingest-worker") | .num_pending + .num_ack_pending] | add // 0')
python3 - "$N" "$base" "$us" "$r0" "$r1" "$pending" "$st" "$(cat /tmp/plant-load.json)" \
  "${A[db]}" "${B[db]}" "${A[nats]}" "${B[nats]}" "${A[nats-ld01]}" "${B[nats-ld01]}" \
  "${A[ingest-ld01]}" "${B[ingest-ld01]}" "${A[reporting-ld01]}" "${B[reporting-ld01]}" <<'PY'
import json, sys
a = sys.argv[1:]
n, base, us, r0, r1, pending = int(a[0]), float(a[1]), int(a[2]), int(a[3]), int(a[4]), int(a[5])
st, load = json.loads(a[6]), json.loads(a[7])
c = lambda i: round((int(a[i + 1]) - int(a[i])) / us, 2)
print(json.dumps({"machines": n, "messages_per_s": load["per_s"], "window_s": round(us / 1e6),
  "cores": {"db_this_plant": round(c(8) - base, 2), "db_baseline_other_plants": base, "nats_hub": c(10), "nats_leaf": c(12),
            "ingest": c(14), "reporting": c(16)},
  "rollup": {"refreshes": r1 - r0, "ms_p50": st["rollupMs"]["p50"], "ms_p95": st["rollupMs"]["p95"], "ms_max": st["rollupMs"]["max"]},
  "ingest_pending_at_end": pending}))
PY
