#!/usr/bin/env bash
# Upgrades an installation to this bundle's release. Run it in the new bundle's folder:
#   ./upgrade.sh --from /opt/oee-lab-<old version>
# It takes over the old installation's settings, logins, certificates and role, loads the images
# that changed (an upgrade bundle carries only those; the rest are on the server already), and
# recreates the services whose image or configuration changed. The data lives in Docker volumes
# and stays. Back to the old release: ./upgrade.sh --from <this folder>, run in the old folder.
set -euo pipefail
cd "$(dirname "$0")"
V=$(cat VERSION); T0=$(date +%s); N=0
step() { N=$((N + 1)); printf '\n[%d] %s\n' "$N" "$1"; }
die() { echo "error: $*" >&2; exit 1; }
[ "${1:-}" = --from ] && [ -d "${2:-}" ] || { sed -n '2,8p' "$0"; exit 2; }
OLD=$(cd "$2" && pwd)
[ -f "$OLD/installed.env" ] || die "$OLD is not an installation (no installed.env)"
[ "$OLD" != "$PWD" ] || die "--from is this folder"
. "$OLD/installed.env"
read -r -a SVC <<<"$SERVICES"
LIVE="$(dirname "$PWD")/oee-lab"   # the stable path install.sh made, a link to the running release
[ -L "$LIVE" ] || die "$LIVE is not a link (install with this release's install.sh first)"
PROFILES="${ANALYTICS:+--profile analytics} ${REPLICA:+--profile replica}"
C="docker compose --project-directory $LIVE -f $LIVE/docker-compose.yml $PROFILES"
echo "upgrade $ROLE ($SITES) from $(cat "$OLD/VERSION") to $V"

step "Check the bundle (SHA256SUMS)"
sha256sum --quiet --ignore-missing -c SHA256SUMS || die "the bundle is damaged or was changed"
echo "  bundle $V OK"

step "Take over settings, logins, certificates"
cp "$OLD/.env" .env; cp "$OLD/installed.env" installed.env
rm -rf certs && cp -a "$OLD/certs" certs
[ -d "$OLD/handover" ] && cp -a "$OLD/handover" handover
sed -i "/^OEE_VERSION=/d" .env; echo "OEE_VERSION=$V" >> .env
# services this release adds to the role: the hub's second and third server (0.3.0)
if [ "$ROLE" != plant ]; then for n in nats-2 nats-3; do [[ " ${SVC[*]} " == *" $n "* ]] || SVC+=("$n"); done; fi
sed -i "/^SERVICES=/d" installed.env; echo "SERVICES=\"${SVC[*]}\"" >> installed.env

step "Load the images that changed"
# this release's compose file (the stable link points at it only once the services start)
mapfile -t NEED < <(docker compose $PROFILES config --images "${SVC[@]}" | sort -u)
for img in "${NEED[@]}"; do
  read -r id file < <(awk -v i="$img" '$1 == i {print $2, $3}' images.txt)
  [ -n "${id:-}" ] || die "$img is not in images.txt"
  if docker image inspect "$id" >/dev/null 2>&1; then docker tag "$id" "$img"; echo "  have   $img"; continue; fi
  [ "$file" != - ] && [ -f "$file" ] || die "$img: not on this server and not in this bundle (install the full bundle)"
  docker load -q -i "$file" >/dev/null
  [ "$(docker image inspect -f '{{.Id}}' "$img")" = "$id" ] || die "$img: wrong image id after loading"
  echo "  loaded $img"
done

step "Recreate what changed"
# Compose sees a new image or new settings, not new contents in a mounted file: those services
# are recreated explicitly.
FORCE=()
changed() { ! cmp -s "$OLD/$1" "$1"; }
for svc in "${SVC[@]}"; do
  case $svc in
    nats|nats-2|nats-3) changed nats/nats.conf && FORCE+=("$svc") ;;
    nats-*)       changed nats/leaf.conf && FORCE+=("$svc") ;;
    rabbitmq-*)   { changed rabbitmq/rabbitmq.conf || changed rabbitmq/definitions.json; } && FORCE+=("$svc") ;;
    clickhouse)   changed clickhouse/init.sh && FORCE+=("$svc") ;;
    db|db-2)      { changed db/start.sh || changed db/pg_hba.conf; } && FORCE+=("$svc") ;;
  esac
done
[ ${#FORCE[@]} -eq 0 ] || echo "  configuration changed for: ${FORCE[*]}"
ln -sfn "$(basename "$PWD")" "$LIVE"; echo "  $LIVE -> $(basename "$PWD")"
$C up -d --wait --wait-timeout 300 --remove-orphans "${SVC[@]}" 2>&1 | grep -E "Recreat|error|Error" | grep -v Recreated || true
[ ${#FORCE[@]} -eq 0 ] || $C up -d --wait --wait-timeout 300 --force-recreate --no-deps "${FORCE[@]}" 2>&1 | grep -E "Recreat|error|Error" | grep -v Recreated || true
# compose stops waiting at the first unhealthy state, and leaves what depends on it unstarted. A
# service that restarts once on its first start gets two minutes; up -d again starts the rest.
for _ in $(seq 1 60); do
  bad=$($C ps -a --format '{{.Service}} {{.State}} {{.Health}}' "${SVC[@]}" | awk '$2 != "running" || ($3 != "" && $3 != "healthy")')
  [ -z "$bad" ] && break
  $C up -d "${SVC[@]}" >/dev/null 2>&1 || true; sleep 2
done
[ -z "$bad" ] || die "not running: $bad (back: ./upgrade.sh --from $PWD, run in $OLD)"
if [ "$ROLE" != plant ]; then
  for s in $SITES; do echo "  $s: $(curl -s "localhost:${DASHBOARD_PORT:-8080}/api/$s/health")"; done
fi
printf '\nUPGRADED to %s in %d s: 1 command, %d steps\n' "$V" $(( $(date +%s) - T0 )) "$N"
