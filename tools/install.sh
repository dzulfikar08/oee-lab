#!/usr/bin/env bash
# Installs the OEE lab from this offline bundle. No internet needed: every image is in images/.
# Run it in the bundle's folder, which stays the installation (upgrade.sh moves to the next one).
#   ./install.sh all                                   central system and plants sg01 and mx01 on this server
#   ./install.sh central [site...]                     the central system for these plants (default: sg01 mx01);
#                                                      writes handover/plant-<site>.tar for each plant server
#   ./install.sh plant <site> --hub tls://<central>:7422,tls://<central>:7432,tls://<central>:7442 --certs plant-<site>.tar
#                                                      one plant's server: its NATS, gateway and machines;
#                                                      --hub lists the hub's three servers (the central
#                                                      server's ports 7422, 7432, 7442; one address will do)
# Options (environment): HUB_NAMES="DNS:central.example,IP:10.0.0.5" (names plants use for the
# central server, in the hub's certificate), ANALYTICS=1 (ClickHouse too), REPLICA=1 (a PostgreSQL
# standby, db-2, that tools/db-failover.sh promotes; on the same server it guards against a
# damaged database, not against losing the server).
# Needs Docker with Compose v2, bash, openssl, sha256sum.
set -euo pipefail
cd "$(dirname "$0")"
V=$(cat VERSION)
T0=$(date +%s); N=0
step() { N=$((N + 1)); printf '\n[%d] %s\n' "$N" "$1"; }
done_() { printf '\nINSTALLED %s (%s) in %d s: 1 command, %d steps. Compose commands: docker compose --project-directory %s ...\n' "$V" "$ROLE" $(( $(date +%s) - T0 )) "$N" "$LIVE"; }
die() { echo "error: $*" >&2; exit 1; }

ROLE=${1:-}; shift || true
SITES=(); HUB=""; CERTS=""
case "$ROLE" in
  all) SITES=(sg01 mx01) ;;
  central) SITES=("$@"); [ ${#SITES[@]} -gt 0 ] || SITES=(sg01 mx01) ;;
  plant)
    SITES=("${1:?plant <site>}"); shift
    while [ $# -gt 0 ]; do case $1 in --hub) HUB=$2; shift 2 ;; --certs) CERTS=$2; shift 2 ;; *) die "unknown option $1" ;; esac; done
    [ -n "$HUB" ] && [ -f "$CERTS" ] || die "plant needs --hub tls://<central>:7422 and --certs plant-<site>.tar from the central install" ;;
  *) sed -n '2,12p' "$0"; exit 2 ;;
esac
# The installation is reached through a stable path, <folder>/../oee-lab, a link to this release's
# folder: the services' mounts stay the same across upgrades, so an upgrade recreates only what changed.
LIVE="$(dirname "$PWD")/oee-lab"
[ ! -e "$LIVE" ] || [ -L "$LIVE" ] || die "$LIVE exists and is not a link to a release folder"
PROFILES="${ANALYTICS:+--profile analytics} ${REPLICA:+--profile replica}"
C="docker compose --project-directory $LIVE -f $LIVE/docker-compose.yml $PROFILES"

# Logins first: the compose file needs them before it answers anything (random, only where missing).
[ -f .env ] || cp .env.example .env
tools/certs.sh passwords >/dev/null

# The services of each role (the plant's own NATS never depends on the central one).
all_services=$(docker compose config --services) || die "docker compose not found or the compose file is invalid"
has() { grep -qx "$1" <<<"$all_services"; }
SERVICES=()
if [ "$ROLE" != plant ]; then
  SERVICES+=(db nats nats-2 nats-3 dashboard); [ "${ANALYTICS:-}" = 1 ] && SERVICES+=(clickhouse); [ "${REPLICA:-}" = 1 ] && SERVICES+=(db-2)
  for s in "${SITES[@]}"; do has "reporting-$s" || die "no plant $s in this release"; SERVICES+=("reporting-$s" "ingest-$s"); done
fi
if [ "$ROLE" != central ]; then
  for s in "${SITES[@]}"; do
    has "nats-$s" || die "no plant $s in this release"
    for svc in "nats-$s" "gateway-$s" "machines-$s" "rabbitmq-$s" "cfx-adapter-$s"; do has "$svc" && SERVICES+=("$svc"); done
  done
fi

step "Check the bundle (SHA256SUMS)"
sha256sum --quiet --ignore-missing -c SHA256SUMS || die "the bundle is damaged or was changed"
echo "  bundle $V OK"

step "Load the images these services need"
# this release's compose file (the stable link points at it only once the services start)
mapfile -t NEED < <(docker compose $PROFILES config --images "${SERVICES[@]}" | sort -u)
for img in "${NEED[@]}"; do
  read -r id file < <(awk -v i="$img" '$1 == i {print $2, $3}' images.txt)
  [ -n "${id:-}" ] || die "$img is not in images.txt"
  if docker image inspect "$id" >/dev/null 2>&1; then docker tag "$id" "$img" 2>/dev/null || true; echo "  have   $img"; continue; fi
  [ "$file" != - ] && [ -f "$file" ] || die "$img: $file is missing from this bundle"
  docker load -q -i "$file" >/dev/null
  got=$(docker image inspect -f '{{.Id}}' "$img" 2>/dev/null) || die "$img did not load"
  [ "$got" = "$id" ] || die "$img loaded as $got, expected $id"
  echo "  loaded $img"
done

step "Settings, logins and certificates"
setenv() { sed -i "/^$1=/d" .env; echo "$1=$2" >> .env; }
setenv OEE_VERSION "$V"
if [ "$ROLE" = plant ]; then
  mkdir -p "certs/plant-${SITES[0]}" && chmod 700 certs
  tar -xf "$CERTS" -C "certs/plant-${SITES[0]}"
  for f in leaf.pem leaf-key.pem trust.pem; do [ -f "certs/plant-${SITES[0]}/$f" ] || die "$CERTS has no $f"; done
  IFS=, read -r -a H <<<"$HUB"   # up to three hub addresses; fewer: the last one again
  setenv HUB_URL "${H[0]}"; setenv HUB_URL_2 "${H[1]:-${H[0]}}"; setenv HUB_URL_3 "${H[2]:-${H[1]:-${H[0]}}}"
  echo "  plant ${SITES[0]}: certificate from the central install, hub $HUB"
else
  SITES="${SITES[*]}" tools/certs.sh all | grep -v '^NATS_' | sed 's/^/  /'
  plants=""; for s in "${SITES[@]}"; do plants+="${plants:+,}$s=http://reporting-$s:8787"; done
  setenv PLANTS "$plants"
  [ "${ANALYTICS:-}" = 1 ] && setenv CLICKHOUSE_URL http://clickhouse:8123
  if [ "$ROLE" = central ]; then
    setenv HUB_LEAF_BIND 0.0.0.0        # plant servers connect to the leaf port (mutual TLS)
    setenv DASHBOARD_BIND 0.0.0.0
    mkdir -p handover
    for s in "${SITES[@]}"; do
      tar -cf "handover/plant-$s.tar" -C "certs/plant-$s" leaf.pem leaf-key.pem trust.pem
      echo "  handover/plant-$s.tar: copy to plant $s's server (its identity on the hub: keep it private)"
    done
  fi
fi
printf '%s\n' "ROLE=$ROLE" "SITES=\"${SITES[*]}\"" "ANALYTICS=${ANALYTICS:-}" "REPLICA=${REPLICA:-}" "SERVICES=\"${SERVICES[*]}\"" > installed.env

step "Start ${#SERVICES[@]} services"
ln -sfn "$(basename "$PWD")" "$LIVE"; echo "  $LIVE -> $(basename "$PWD")"
$C up -d --wait --wait-timeout 300 "${SERVICES[@]}" 2>&1 | grep -vE "^ *(Container|Network|Volume) .* (Creat|Start|Healthy|Waiting|Running)" || true
# compose stops waiting at the first unhealthy state, and leaves what depends on it unstarted. A
# service that restarts once on its first start gets two minutes; up -d again starts the rest.
for _ in $(seq 1 60); do
  bad=$($C ps -a --format '{{.Service}} {{.State}} {{.Health}}' "${SERVICES[@]}" | awk '$2 != "running" || ($3 != "" && $3 != "healthy")')
  [ -z "$bad" ] && break
  $C up -d "${SERVICES[@]}" >/dev/null 2>&1 || true; sleep 2
done
[ -z "$bad" ] || die "not running: $bad"

step "Check that data flows"
if [ "$ROLE" = plant ]; then
  mon=$(docker compose port "nats-${SITES[0]}" 8222 | sed 's/0.0.0.0/127.0.0.1/')
  stored() { curl -s "http://$mon/jsz?streams=true" | grep -o '"messages": *[0-9]*' | grep -o '[0-9]*$' | awk '{s += $1} END {print s + 0}'; }
  a=$(stored); sleep 10; b=$(stored)
  echo "  plant ${SITES[0]}: $((b - a)) messages stored in 10 s"
  [ "$b" -gt "$a" ] || die "nothing stored at the plant"
  leaf=$(curl -s "http://$mon/leafz" | grep -c '"name"' || true)
  echo "  WAN link to the hub: $([ "$leaf" -gt 0 ] && echo connected || echo 'not connected (the plant keeps storing; check --hub and the firewall)')"
else
  for s in "${SITES[@]}"; do
    for _ in $(seq 1 60); do curl -sf "localhost:${DASHBOARD_PORT:-8080}/api/$s/health" >/dev/null && break; sleep 1; done
    echo "  $s: $(curl -s "localhost:${DASHBOARD_PORT:-8080}/api/$s/health")"
  done
  echo "  plants connected to the hub: $(curl -s localhost:8222/leafz | grep -o '"name": *"[^"]*"' | cut -d'"' -f4 | paste -sd' ' || true)"
fi
done_
