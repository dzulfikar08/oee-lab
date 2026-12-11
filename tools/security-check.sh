#!/usr/bin/env bash
# What the NATS security refuses and what it lets through (nats/nats.conf, nats/leaf.conf).
# Every line prints PASS or FAIL; the exit code is the number of FAILs.
#   tools/security-check.sh
# Clients: the hub (TLS, password) and plant sg01's NATS (password), from the host. Leaf nodes:
# a throwaway NATS on the central network trying to join the hub as a plant, with certificates
# made in a temporary folder: one from another CA, one from the lab CA for a plant the hub doesn't
# list, one with none at all, and one with a real plant's certificate (must work).
set -uo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a
fails=0
ok()  { echo "PASS  $1"; }
bad() { echo "FAIL  $1"; fails=$((fails + 1)); }
expect() {   # <description> <want: ok|refused> <command...>
  local what=$1 want=$2; shift 2
  local out; out=$("$@" 2>&1); local got=refused; [ "$out" = connected ] && got=ok
  local why=""; [ "$got" = refused ] && why=" ($(echo "$out" | tr -s "\n " " " | cut -c1-90))"
  [ "$got" = "$want" ] && ok "$what$why" || bad "$what (got $got: ${out:0:100})"
}

nats_try() {   # <url> [user] [pass] [ca]: prints "connected" or the error
  (cd reporting-service && bun -e '
    import { connect } from "@nats-io/transport-node";
    const [url, user, pass, ca] = process.argv.slice(1);
    try {
      const nc = await connect({ servers: url, reconnect: false, timeout: 3000,
        ...(user ? { user, pass } : {}), ...(ca ? { tls: { caFile: ca } } : {}) });
      await nc.flush(); console.log("connected"); await nc.close();
    } catch (e) { console.log(String((e as Error).message ?? e)); }' "$@")
}
plain_try() {   # <port> <user> <pass>: a client that speaks no TLS at all; "connected" only if it gets PONG
  bash -c 'exec 3<>/dev/tcp/127.0.0.1/'"$1"' || exit
    IFS= read -r -t 3 info <&3
    printf "CONNECT {\"verbose\":false,\"user\":\"%s\",\"pass\":\"%s\"}\r\nPING\r\n" "$1" "$2" >&3
    if IFS= read -r -t 3 r <&3 && [ "${r%$'"'"'\r'"'"'}" = PONG ]; then echo connected
    else echo "no PONG: the server announced $(echo "$info" | grep -o "\"tls_required\":[a-z]*") and closed the connection"; fi' _ "$2" "$3"
}
mqtt_try() {   # <user or ""> <pass or "">
  (cd machine-app && bun -e '
    import mqtt from "mqtt";
    const [user, pass] = process.argv.slice(1);
    try {
      const c = await mqtt.connectAsync("mqtt://localhost:1883", { reconnectPeriod: 0, connectTimeout: 3000,
        ...(user ? { username: user, password: pass } : {}) });
      console.log("connected"); await c.endAsync();
    } catch (e) { console.log(String((e as Error).message ?? e)); }' "$@")
}

CA=$PWD/certs/clients/trust.pem
echo "== hub, clients (port 4222)"
expect "plain TCP, right password, no TLS"      refused plain_try 4222 admin "$NATS_HUB_ADMIN_PASSWORD"
expect "TLS, no login"                          refused nats_try tls://localhost:4222 "" "" "$CA"
expect "TLS, wrong password"                    refused nats_try tls://localhost:4222 admin wrong "$CA"
expect "TLS, a plant's login on the hub"        refused nats_try tls://localhost:4222 gateway "$NATS_PLANT_GATEWAY_PASSWORD" "$CA"
expect "TLS, admin login"                       ok      nats_try tls://localhost:4222 admin "$NATS_HUB_ADMIN_PASSWORD" "$CA"
echo "== plant sg01, clients (port 4223) and MQTT devices (1883)"
expect "no login"                               refused nats_try nats://localhost:4223
expect "the hub's admin login at the plant"     refused nats_try nats://localhost:4223 admin "$NATS_HUB_ADMIN_PASSWORD"
expect "gateway login"                          ok      nats_try nats://localhost:4223 gateway "$NATS_PLANT_GATEWAY_PASSWORD"
expect "gateway login, a client without TLS"    ok      plain_try 4223 gateway "$NATS_PLANT_GATEWAY_PASSWORD"
expect "MQTT, no login"                         refused mqtt_try "" ""
expect "MQTT, wrong password"                   refused mqtt_try devices wrong
expect "MQTT, devices login"                    ok      mqtt_try devices "$NATS_PLANT_DEVICES_PASSWORD"

echo "== hub, leaf nodes (port 7422): who may join as a plant"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"; docker rm -f oee-leaftest >/dev/null 2>&1' EXIT
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj "/CN=other CA" \
  -keyout "$tmp/other-ca-key.pem" -out "$tmp/other-ca.pem" 2>/dev/null
mkcert() {   # <name> <cn> <ca> <ca key>
  printf 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\n' > "$tmp/ext"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$2" -keyout "$tmp/$1-key.pem" -out "$tmp/$1.csr" 2>/dev/null
  openssl x509 -req -in "$tmp/$1.csr" -CA "$3" -CAkey "$4" -CAcreateserial -CAserial "$tmp/serial" -days 1 -extfile "$tmp/ext" -out "$tmp/$1.pem" 2>/dev/null
}
mkcert foreign leaf-sg01 "$tmp/other-ca.pem" "$tmp/other-ca-key.pem"       # right name, wrong CA
mkcert unknown leaf-zz99 certs/ca/ca.pem certs/ca/ca-key.pem                       # right CA, no such plant
cp certs/plant-mx01/leaf.pem "$tmp/real.pem"; cp certs/plant-mx01/leaf-key.pem "$tmp/real-key.pem"
cp certs/clients/trust.pem "$tmp/trust.pem"; chmod 644 "$tmp"/*.pem; chmod 755 "$tmp"

leaf_try() {   # <cert name or "none">: a leaf node with that client certificate; prints "connected" or why not
  local remote
  if [ "$1" = none ]; then remote='{ url: "tls://nats:7422", tls { ca_file: "/t/trust.pem" } }'
  else remote="{ url: \"tls://nats:7422\", tls { cert_file: \"/t/$1.pem\", key_file: \"/t/$1-key.pem\", ca_file: \"/t/trust.pem\" } }"; fi
  printf 'server_name: leaftest\nport: 4222\nhttp_port: 8222\nleafnodes { reconnect: 1, remotes: [ %s ] }\n' "$remote" > "$tmp/leaf.conf"
  docker rm -f oee-leaftest >/dev/null 2>&1
  docker run -d --name oee-leaftest --network oee-lab_default -v "$tmp:/t:ro" nats:2.15-alpine -c /t/leaf.conf >/dev/null
  local n=0
  for _ in $(seq 1 10); do
    sleep 1
    n=$(docker exec oee-leaftest wget -qO- http://localhost:8222/leafz 2>/dev/null | grep -o '"leafnodes": *[0-9]*' | grep -o '[0-9]*$')
    [ "${n:-0}" -gt 0 ] && break
  done
  if [ "${n:-0}" -gt 0 ]; then echo connected; else docker logs oee-leaftest 2>&1 | grep -iE "error|tls|authoriz" | tail -1; fi
  docker rm -f oee-leaftest >/dev/null 2>&1
}
expect "plant name, certificate from another CA"       refused leaf_try foreign
expect "lab CA, a plant the hub doesn't list"          refused leaf_try unknown
expect "no client certificate"                         refused leaf_try none
expect "a listed plant's certificate (mx01)"           ok      leaf_try real
retired=$(ls -d certs/ca-retired-* 2>/dev/null | tail -1)
if [ -n "$retired" ]; then   # after tools/cert-rotate.sh ca: the old CA's certificates no longer count
  mkcert oldca leaf-mx01 "$retired/ca.pem" "$retired/ca-key.pem"
  expect "a listed plant, certificate from the retired CA" refused leaf_try oldca
fi
# the real mx01 leaf was not affected by its double joining for a moment
sleep 3
n=$(curl -s localhost:8222/leafz | jq '[.leafs[] | select(.name == "oee-mx01")] | length')
[ "$n" = 1 ] && ok "mx01's own leaf still connected" || bad "mx01's own leaf connections: $n"

echo "$fails failed"
exit "$fails"
