#!/usr/bin/env bash
# Certificates and NATS passwords for the lab. Run once before the first `docker compose up`.
#   tools/certs.sh               a CA, the hub's server certificate, one client certificate per plant;
#                                random NATS passwords added to .env (only those not set yet)
#   tools/certs.sh leaf <site>   a new certificate for one plant's leaf node (rotation)
#   tools/certs.sh hub           a new server certificate for the hub (rotation); HUB_NAMES adds the
#                                names plants on other servers use for it ("DNS:central.plant.lan,IP:10.0.0.5")
#   tools/certs.sh ca <name>     a second CA in certs/ca-<name>/ (a customer's own CA)
#   tools/certs.sh passwords     only the NATS passwords in .env (a plant server: its CA is central)
#   tools/certs.sh trust <dir>.. the CAs everyone trusts: certs/ca*/ca.pem of the dirs given, copied
#                                to every folder below (during a CA switch: the old and the new one)
# New certificates are signed by the CA in $CA_DIR (default certs/ca). tools/cert-rotate.sh uses this.
#
# What it protects (IEC 62443 terms): the WAN link from a plant's NATS to the hub is the conduit
# between the plant zone and the central zone. It is mutual TLS: the hub proves itself with its
# server certificate, and each plant with its own client certificate, whose name (CN=leaf-<site>)
# is the plant's identity on the hub. Central services reach the hub over TLS too. Inside a plant,
# clients log in with a password over plain TCP: PLCs, line HMIs and meters often can't do TLS.
#
# One folder per machine, holding only what it needs; each is mounted as a folder (a file mounted
# on its own would keep the old copy in the container after a rotation):
#   certs/ca/             the CA's key and certificate: never mounted anywhere
#   certs/hub/            server.pem, server-key.pem, trust.pem   (the hub)
#   certs/plant-<site>/   leaf.pem, leaf-key.pem, trust.pem       (that plant's NATS)
#   certs/clients/        trust.pem                               (central services, tools)
# certs/ holds private keys and is not committed. A real site uses its own CA (tools/cert-rotate.sh ca).
set -euo pipefail
cd "$(dirname "$0")/.."
D=certs
mkdir -p "$D" && chmod 700 "$D"
SITES=${SITES:-"sg01 mx01 ld01"}
DAYS=${DAYS:-825}
CA_DIR=${CA_DIR:-$D/ca}

ca() {   # <dir> <name>: a CA key and self-signed certificate
  local dir=$1 name=$2
  mkdir -p "$dir" && chmod 700 "$dir"
  [ -f "$dir/ca.pem" ] && return
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -subj "/O=oee-lab/CN=$name" -keyout "$dir/ca-key.pem" -out "$dir/ca.pem" 2>/dev/null
  chmod 600 "$dir/ca-key.pem"
  echo "CA: $dir/ca.pem ($name)"
}

sign() {   # <out dir> <base name> <subject CN> <extKeyUsage> <SAN or "">: key and certificate, swapped in atomically
  local dir=$1 base=$2 cn=$3 eku=$4 san=$5 ext
  mkdir -p "$dir"
  ext=$(mktemp)
  { echo "basicConstraints=CA:FALSE"; echo "keyUsage=digitalSignature,keyEncipherment"; echo "extendedKeyUsage=$eku"
    [ -n "$san" ] && echo "subjectAltName=$san"; } > "$ext"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$cn" \
    -keyout "$dir/.$base-key.pem" -out "$dir/.$base.csr" 2>/dev/null
  openssl x509 -req -in "$dir/.$base.csr" -CA "$CA_DIR/ca.pem" -CAkey "$CA_DIR/ca-key.pem" -CAcreateserial \
    -CAserial "$CA_DIR/ca.srl" -days "$DAYS" -extfile "$ext" -out "$dir/.$base.pem" 2>/dev/null
  rm -f "$dir/.$base.csr" "$ext"
  chmod 644 "$dir/.$base-key.pem"   # read by the server in its container; certs/ itself is private
  # key first, then certificate: a reload in between sees the old pair or fails, never a mismatch it accepts
  mv "$dir/.$base-key.pem" "$dir/$base-key.pem"; mv "$dir/.$base.pem" "$dir/$base.pem"
  echo "$cn: $dir/$base.pem (serial $(openssl x509 -noout -serial -in "$dir/$base.pem" | cut -d= -f2), CA $(openssl x509 -noout -issuer -in "$dir/$base.pem" | sed 's/.*CN *= *//'), until $(openssl x509 -noout -enddate -in "$dir/$base.pem" | cut -d= -f2))"
}

# the three hub servers share one certificate; clientAuth too: they prove themselves to each other on the
# cluster routes (mutual TLS) with it
hub()  { sign "$D/hub" server hub serverAuth,clientAuth "DNS:nats,DNS:nats-2,DNS:nats-3,DNS:localhost,IP:127.0.0.1${HUB_NAMES:+,$HUB_NAMES}"; }
leaf() { sign "$D/plant-$1" leaf "leaf-$1" clientAuth ""; }

trust() {   # <ca dir>...: the bundle of their CA certificates, into every machine's folder
  local tmp; tmp=$(mktemp)
  for c in "$@"; do cat "$c/ca.pem"; done > "$tmp"
  for dir in "$D/hub" "$D/clients" "$D"/plant-*; do
    [ -d "$dir" ] || mkdir -p "$dir"
    cp "$tmp" "$dir/.trust.pem" && chmod 644 "$dir/.trust.pem" && mv "$dir/.trust.pem" "$dir/trust.pem"
  done
  rm -f "$tmp"
  echo "trusted everywhere: $(for c in "$@"; do openssl x509 -noout -subject -in "$c/ca.pem" | sed 's/.*CN *= *//'; done | paste -sd, -)"
}

passwords() {   # random passwords for every NATS user, added to .env only where missing
  [ -f .env ] || cp .env.example .env
  for k in NATS_HUB_INGEST_PASSWORD NATS_HUB_REPORTING_PASSWORD NATS_HUB_ADMIN_PASSWORD \
           NATS_PLANT_GATEWAY_PASSWORD NATS_PLANT_CFX_PASSWORD NATS_PLANT_DEVICES_PASSWORD NATS_PLANT_ADMIN_PASSWORD; do
    if ! grep -q "^$k=." .env; then
      sed -i "/^$k=/d" .env
      echo "$k=$(openssl rand -hex 16)" >> .env
      echo "$k: new, in .env"
    fi
  done
}

case "${1:-all}" in
  all)   ca "$D/ca" "oee-lab CA"; [ -f "$D/hub/server.pem" ] || hub
         for s in $SITES; do [ -f "$D/plant-$s/leaf.pem" ] || leaf "$s"; done
         [ -f "$D/clients/trust.pem" ] || trust "$D/ca"
         passwords ;;
  leaf)  leaf "$2" ;;
  hub)   hub ;;
  ca)    ca "$D/ca-$2" "$2 CA" ;;
  trust) shift; trust "$@" ;;
  passwords) passwords ;;
  *)     echo "usage: $0 [all | leaf <site> | hub | ca <name> | trust <ca dir>... | passwords]" >&2; exit 2 ;;
esac
