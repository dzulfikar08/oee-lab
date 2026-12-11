#!/usr/bin/env bash
# Installs and upgrades a release on two "site servers" with no internet: a central server and
# plant sg01's server, each with its own Docker daemon (tools/airgap/Dockerfile), joined by a
# network with no route out (the WAN between plant and centre, nothing else).
#   tools/airgap-test.sh install <version>    fresh servers, then install.sh central / plant
#   tools/airgap-test.sh upgrade <version>    upgrade.sh on both, while probing the dashboard API
#                                             every 0.25 s and counting what the plant stored
#   tools/airgap-test.sh down                 remove both servers and their data
# Each server gets only the bundle files its role needs, the way a site would copy them.
set -euo pipefail
cd "$(dirname "$0")/.."
NET=oee-wan; CEN=oee-site-central; PLA=oee-site-plant
cen() { docker exec "$CEN" bash -c "$*"; }
pla() { docker exec "$PLA" bash -c "$*"; }
ts() { date +%H:%M:%S; }

case "${1:-}" in
  install)
    V=${2:?version}; [ -d "dist/oee-lab-$V" ] || { echo "no dist/oee-lab-$V (tools/bundle.sh $V)" >&2; exit 1; }
    "$0" down >/dev/null 2>&1 || true
    docker build -q -t oee-lab/site-server tools/airgap >/dev/null
    docker network create --internal "$NET" >/dev/null
    for s in "$CEN:central" "$PLA:plant-sg01"; do
      docker run -d --privileged --name "${s%%:*}" --hostname "${s#*:}" --network "$NET" --network-alias "${s#*:}" \
        -e DOCKER_TLS_CERTDIR= oee-lab/site-server >/dev/null
    done
    for s in $CEN $PLA; do until docker exec "$s" docker info >/dev/null 2>&1; do sleep 1; done; done
    echo "$(ts) two site servers up, on a network with no route out"
    echo "  internet from central: $(cen 'curl -sS -m 5 -o /dev/null https://registry-1.docker.io 2>&1 | head -c 70 || true')"
    echo "  docker pull at central: $(cen 'timeout 20 docker pull -q alpine 2>&1 | tail -1 | head -c 90 || true')"
    echo "$(ts) copy the bundle (central: no ClickHouse, the analytics profile is not installed; plant: its images only)"
    tar -C dist -cf - --exclude='*/images/clickhouse_*' "oee-lab-$V" | docker exec -i "$CEN" tar -xf - -C /opt
    tar -C dist -cf - --exclude='*/images/clickhouse_*' --exclude='*/images/timescale_*' \
      --exclude='*/images/oee-lab_reporting_*' --exclude='*/images/oee-lab_ingest_*' --exclude='*/images/oee-lab_dashboard_*' \
      "oee-lab-$V" | docker exec -i "$PLA" tar -xf - -C /opt
    echo "  central: $(cen "du -sh /opt/oee-lab-$V | cut -f1"), plant: $(pla "du -sh /opt/oee-lab-$V | cut -f1")"
    # containers inside a site server can't resolve the other server's name here (no DNS on this
    # network); a site has DNS, and many plants use the address anyway: in the certificate and the URL
    IP=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$CEN")
    echo; echo "======== central server: HUB_NAMES=DNS:central,IP:$IP ./install.sh central sg01"
    cen "cd /opt/oee-lab-$V && HUB_NAMES=DNS:central,IP:$IP ./install.sh central sg01"
    docker exec "$CEN" cat "/opt/oee-lab-$V/handover/plant-sg01.tar" | docker exec -i "$PLA" bash -c 'cat > /opt/plant-sg01.tar'
    echo; echo "======== plant server: ./install.sh plant sg01 --hub tls://$IP:7422 --certs /opt/plant-sg01.tar"
    pla "cd /opt/oee-lab-$V && ./install.sh plant sg01 --hub tls://$IP:7422 --certs /opt/plant-sg01.tar"
    echo; echo "======== end to end, seen from the central server"
    for _ in $(seq 1 60); do cen 'curl -s localhost:8222/leafz' | grep -q oee-sg01 && break; sleep 1; done
    sleep 15
    echo "  plants on the hub: $(cen "curl -s localhost:8222/leafz | jq -c '[.leafs[].name]'")"
    echo "  newest event in sg01's database: $(cen "cd /opt/oee-lab-$V && docker compose exec -T db psql -U oee -d oee_sg01 -Atc 'select round(extract(epoch from now() - max(ts))::numeric, 1) from lamp_event'") s ago"
    echo "  floor now: $(cen "curl -s localhost:8080/api/sg01/summary | jq -c '.states // .live // . | tostring | .[0:160]'")" ;;

  upgrade)
    V=${2:?version}; [ -d "dist/oee-lab-$V" ] || { echo "no dist/oee-lab-$V" >&2; exit 1; }
    OLD=$(cen 'ls -d /opt/oee-lab-* | sort -V | tail -1'); OLDP=$(pla 'ls -d /opt/oee-lab-* | sort -V | tail -1')
    tar -C dist -cf - "oee-lab-$V" | docker exec -i "$CEN" tar -xf - -C /opt
    tar -C dist -cf - --exclude='*/images/oee-lab_reporting_*' --exclude='*/images/oee-lab_ingest_*' \
      --exclude='*/images/oee-lab_dashboard_*' --exclude='*/images/timescale_*' --exclude='*/images/clickhouse_*' \
      "oee-lab-$V" | docker exec -i "$PLA" tar -xf - -C /opt
    echo "  upgrade bundle: $(du -sh "dist/oee-lab-$V" | cut -f1), images in it: $(grep -vc ' -$' "dist/oee-lab-$V/images.txt")"
    # probe the dashboard API on the central server every 0.25 s while both upgrade
    cen 'rm -f /tmp/probe; (while :; do printf "%s %s\n" "$(date +%s%N)" "$(curl -s -m 2 -o /dev/null -w "%{http_code}" localhost:8080/api/sg01/summary)"; sleep 0.25; done) > /tmp/probe 2>&1 & echo $! > /tmp/probe.pid'
    pla 'rm -f /tmp/outbox; (while :; do curl -s -m 1 localhost:8082/ | jq -r ".outbox_pending // \"?\"" ; sleep 0.25; done) > /tmp/outbox 2>&1 & echo $! > /tmp/outbox.pid'
    sleep 3
    echo; echo "======== central server: ./upgrade.sh --from $OLD"
    cen "cd /opt/oee-lab-$V && ./upgrade.sh --from $OLD"
    echo; echo "======== plant server: ./upgrade.sh --from $OLDP"
    pla "cd /opt/oee-lab-$V && ./upgrade.sh --from $OLDP"
    sleep 10
    cen 'kill $(cat /tmp/probe.pid)'; pla 'kill $(cat /tmp/outbox.pid)'
    echo; echo "======== what the upgrade cost"
    cen 'awk "{n++; if (\$2 != 200) {bad++; if (!s) s = \$1; e = \$1} } END {printf \"  dashboard API: %d of %d probes failed, over %.1f s\\n\", bad, n, (e - s) / 1e9}" /tmp/probe'
    echo "  gateway outbox at the plant: at most $(pla 'grep -E "^[0-9]+$" /tmp/outbox | sort -n | tail -1') messages waiting"
    # the plant keeps storing; the hub sources it. Wait until the hub has all the plant stored then.
    plant=$(pla "curl -s localhost:8223/jsz?streams=true | jq '[.account_details[0].stream_detail[] | select(.name | test(\"^PLANT(_[0-9]+)?\$\")) | .state.messages] | add'")
    t0=$(date +%s)
    while :; do
      hub=$(cen "curl -s localhost:8222/jsz?streams=true | jq '[.account_details[0].stream_detail[] | select(.name | test(\"^OEE_SG01(_[0-9]+)?\$\")) | .state.messages] | add'")
      [ "$hub" -ge "$plant" ] && break
      [ $(( $(date +%s) - t0 )) -gt 180 ] && break
      sleep 1
    done
    echo "  plant had stored $plant; the hub had $hub, $(( $(date +%s) - t0 )) s later ($([ "$hub" -ge "$plant" ] && echo 'caught up' || echo 'NOT caught up'))"
    echo "  versions: $(cen "curl -s localhost:8080/api/sg01/health")" ;;

  down)
    docker rm -f -v "$CEN" "$PLA" >/dev/null 2>&1 || true   # -v: with their own /var/lib/docker volumes
    docker network rm "$NET" >/dev/null 2>&1 || true
    echo "site servers removed" ;;
  *) sed -n '2,9p' "$0"; exit 2 ;;
esac
