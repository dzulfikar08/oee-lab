#!/usr/bin/env bash
# Certificate rotation on the running lab, measured.
#   tools/cert-rotate.sh hub            a new server certificate for the hub, reloaded (SIGHUP)
#   tools/cert-rotate.sh leaf <site>    a new client certificate for one plant, that plant's NATS restarted
#   tools/cert-rotate.sh ca <name>      every certificate moves to a new CA (e.g. the customer's own)
#
# How each is done, and why:
# - The hub reloads its TLS on SIGHUP; open connections keep going, new ones get the new certificate.
# - A plant's NATS does not reload the client certificate of its leaf connection, so it restarts.
#   That takes a few seconds at the plant: the gateway keeps messages in its outbox, the CFX
#   adapter leaves them in RabbitMQ, and both send them when it is back.
# - A CA switch, in an order where nothing ever has to trust a certificate it doesn't know:
#   1. everyone trusts both CAs (hub reloaded; central services and plants restarted, one by one,
#      since they read the CA file when they start);
#   2. each plant gets a certificate from the new CA (its NATS restarted);
#   3. the hub gets one too (reloaded);
#   4. everyone trusts only the new CA (hub reloaded): a certificate from the old CA is refused now.
#   certs/ca then holds the new CA; the old one moves to certs/ca-retired-<date>.
#
# While it runs, it samples every 0.2 s: each plant's leaf connection on the hub, the gateway's
# outbox (sg01), the dashboard API (sg01). Afterwards it waits until the hub has every message the
# plants stored and the ingest has caught up, and prints the TLS and login errors the hub logged.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a
SITES=${SITES:-"sg01 mx01"}
declare -A MON=([sg01]=8223 [mx01]=8224 [ld01]=8225)

log() { printf '%s %s\n' "$(date +%H:%M:%S.%3N)" "$*"; }
hup() { docker compose kill -s HUP "$1" >/dev/null 2>&1; }
hup_hub() { hup nats; hup nats-2; hup nats-3; }   # the three hub servers share the certificate
leafs() { curl -s localhost:8222/leafz | jq -r '[.leafs[].name] | join(" ")'; }
wait_leaf() {   # <site>: until the hub has its leaf connection again
  local t0; t0=$(date +%s%N)
  until leafs | grep -qw "oee-$1"; do
    sleep 0.1
    if (( ($(date +%s%N) - t0) / 1000000000 > 60 )); then log "plant $1 did not come back in 60 s"; return 1; fi
  done
}
restart_leaf() {   # <site>
  log "restart nats-$1"
  docker compose restart nats-"$1" >/dev/null 2>&1
  wait_leaf "$1"; log "plant $1 connected again"
}
restart_central() {   # services that read the CA file when they start, one at a time
  for s in $SITES; do
    for svc in ingest-$s reporting-$s; do
      log "restart $svc"; docker compose restart "$svc" >/dev/null 2>&1
      [[ $svc == reporting-* ]] && until curl -sf "localhost:8080/api/$s/meta" >/dev/null; do sleep 0.2; done
    done
  done
}

# ---- sampling in the background
samples=$(mktemp); trap 'kill $sampler 2>/dev/null; rm -f "$samples"' EXIT
(
  while :; do
    l=$(leafs)
    o=$(curl -s -m 1 localhost:8082/ | jq -r '.outbox_pending // "?"' 2>/dev/null || echo "?")
    a=$(curl -s -m 1 -o /dev/null -w '%{http_code}' localhost:8080/api/sg01/summary || true)
    printf '%s|%s|%s|%s\n' "$(date +%s%N)" "$l" "$o" "$a"
    sleep 0.2
  done
) > "$samples" &
sampler=$!
t_start=$(date -u +%Y-%m-%dT%H:%M:%SZ)

case "${1:-}" in
  hub)
    log "hub: new certificate"; tools/certs.sh hub
    hup_hub; sleep 2; log "hub reloaded" ;;
  leaf)
    [ -n "${2:-}" ] || { echo "usage: $0 leaf <site>" >&2; exit 2; }
    tools/certs.sh leaf "$2"; restart_leaf "$2" ;;
  ca)
    name=${2:?usage: $0 ca <name>}; new=certs/ca-$name
    tools/certs.sh ca "$name"
    log "1. trust the old and the new CA";  tools/certs.sh trust certs/ca "$new"
    hup_hub; restart_central; for s in $SITES; do restart_leaf "$s"; done
    log "2. plants: certificates from the new CA"
    for s in $SITES; do CA_DIR=$new tools/certs.sh leaf "$s"; restart_leaf "$s"; done
    log "3. hub: certificate from the new CA"; CA_DIR=$new tools/certs.sh hub; hup_hub; sleep 2
    log "4. trust only the new CA";        tools/certs.sh trust "$new"; hup_hub; sleep 2
    retired=certs/ca-retired-$(date +%Y%m%d%H%M%S); mv certs/ca "$retired"; mv "$new" certs/ca
    log "certs/ca is now the $name CA; the old one is in $retired" ;;
  *) sed -n '2,5p' "$0" >&2; exit 2 ;;
esac

# ---- settle: every plant connected, the hub has what the plants stored, the ingest caught up
for s in $SITES; do wait_leaf "$s"; done
plant() { curl -s "localhost:${MON[$1]}/jsz?streams=true" | jq '[.account_details[0].stream_detail[] | select(.name | test("^PLANT(_[0-9]+)?$")) | .state.messages] | add'; }
hubn()  { curl -s 'localhost:8222/jsz?streams=true' | jq --arg s "^OEE_$(echo "$1" | tr a-z A-Z)(_[0-9]+)?$" '[.account_details[0].stream_detail[] | select(.name | test($s)) | .state.messages] | add'; }
pending() { curl -s 'localhost:8222/jsz?consumers=true' | jq '[.account_details[0].stream_detail[] | select(.name | test("^OEE_")) | .consumer_detail[]? | select(.name == "ingest-worker") | .num_pending + .num_ack_pending] | add // 0'; }
sleep 3
for s in $SITES; do
  p=$(plant "$s"); until [ "$(hubn "$s")" -ge "$p" ]; do sleep 0.2; done
done
until [ "$(pending)" -le 20 ]; do sleep 0.2; done
kill $sampler 2>/dev/null; wait $sampler 2>/dev/null || true

# ---- report
python3 - "$samples" "$SITES" <<'PY'
import sys
rows = [l.rstrip("\n").split("|") for l in open(sys.argv[1]) if l.count("|") == 3]
sites = sys.argv[2].split()
for s in sites:   # longest stretch without this plant's leaf connection
    gap = longest = 0.0; start = None
    for t, l, o, a in rows:
        t = int(t) / 1e9
        if f"oee-{s}" in l.split(): start = None
        else:
            start = start or t; longest = max(longest, t - start)
    print(f"plant {s}: longest time without its WAN link {longest:.1f} s")
outbox = [int(o) for t, l, o, a in rows if o.isdigit()]
print(f"gateway sg01 outbox: at most {max(outbox, default=0)} messages waiting")
api = [a for t, l, o, a in rows]
print(f"dashboard API sg01: {sum(a != '200' for a in api)} of {len(api)} samples not 200")
PY
for s in $SITES; do echo "plant $s stored $(plant "$s"), hub has $(hubn "$s") (equal: nothing lost or doubled)"; done
echo "hub log since the start: $(docker compose logs --since "$t_start" nats 2>&1 | grep -ciE 'tls handshake error|authorization violation|certificate') TLS/login errors"
docker compose logs --since "$t_start" nats 2>&1 | grep -iE 'tls handshake error|authorization violation|certificate' | sed 's/^[^|]*| //' | cut -c1-150 | sort | uniq -c | sort -rn | head -5 || true
