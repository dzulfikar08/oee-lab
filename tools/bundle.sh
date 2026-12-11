#!/usr/bin/env bash
# Builds an offline bundle on the connected side: everything a site needs to install or upgrade
# without internet access.
#   tools/bundle.sh <version>                   a full bundle: every image
#   tools/bundle.sh <version> --since <prev>    an upgrade bundle: only the images whose content
#                                               changed since dist/oee-lab-<prev> (the others are
#                                               already on the site)
#   SCAN=0 tools/bundle.sh ...                  without the Trivy scan
# Output: dist/oee-lab-<version>/
#   docker-compose.yml   the release: no build steps, every image fixed (built ones at <version>,
#                        upstream ones by digest), pull_policy never
#   images/*.tar.zst     one file per image (docker load reads zstd), images.txt lists them:
#                        <image> <image id> <file or "-" when the site has it already>
#   nats/ rabbitmq/ clickhouse/ db/   the configuration the services mount
#   install.sh upgrade.sh tools/certs.sh tools/cert-rotate.sh tools/db-failover.sh .env.example INSTALL.md
#   scan.txt             Trivy: HIGH and CRITICAL vulnerabilities with a fix available, per image
#   SHA256SUMS           checked by install.sh and upgrade.sh before anything else
set -euo pipefail
cd "$(dirname "$0")/.."
V=${1:?usage: tools/bundle.sh <version> [--since <previous version>]}
PREV=""; [ "${2:-}" = --since ] && PREV=${3:?--since needs a version}
OUT=dist/oee-lab-$V
[ -e "$OUT" ] && { echo "$OUT exists" >&2; exit 1; }
[ -z "$PREV" ] || [ -f "dist/oee-lab-$PREV/images.txt" ] || { echo "no dist/oee-lab-$PREV/images.txt" >&2; exit 1; }
t0=$(date +%s)
mkdir -p "$OUT/images" "$OUT/tools"

echo "== build the images at $V"
export OEE_VERSION=$V
docker compose --profile analytics build >/dev/null

echo "== the release compose file"
python3 - "$V" "$OUT/docker-compose.yml" <<'PY'
import sys, yaml
v, out = sys.argv[1:]
c = yaml.safe_load(open("docker-compose.yml"))   # anchors and << merges resolved
c = {k: x for k, x in c.items() if not k.startswith("x-")}
for name, svc in list(c["services"].items()):
    if "scale" in svc.get("profiles", []):          # the synthetic scale-test plant stays in the lab
        del c["services"][name]; continue
    svc.pop("build", None)
    # upstream images by version tag: their identity is the image id in images.txt, which install.sh
    # checks after loading (a registry digest does not survive docker save and load everywhere)
    svc["image"] = svc["image"].replace("${OEE_VERSION:-dev}", v).split("@sha256:")[0]
    svc["pull_policy"] = "never"                     # never reach for a registry on site
    env = svc.get("environment")
    if isinstance(env, dict) and "OEE_VERSION" in env: env["OEE_VERSION"] = v
for vol in list(c.get("volumes", {})):
    if vol.endswith("ld01"): del c["volumes"][vol]
head = (f"# The OEE lab, release {v}, made by tools/bundle.sh from the lab's docker-compose.yml\n"
        "# (see its comments for what each service is). Installed by install.sh, upgraded by upgrade.sh.\n")
open(out, "w").write(head + yaml.safe_dump(c, sort_keys=False, width=200))
PY
grep -q "build:" "$OUT/docker-compose.yml" && { echo "build: left in the release" >&2; exit 1; }

echo "== images"
# the passwords are required by the compose file; for listing images any value does
placeholders=$(grep -o '^NATS_[A-Z_]*_PASSWORD' .env.example | sed 's/$/=x/' | tr '\n' ' ')
mapfile -t IMAGES < <(env $placeholders docker compose -f "$OUT/docker-compose.yml" --profile analytics --profile replica config --images | sort -u)
[ ${#IMAGES[@]} -gt 0 ] || { echo "no images listed from the release compose file" >&2; exit 1; }
declare -A PINNED   # version tag -> the digest-pinned reference in the lab's compose file
while read -r ref; do [[ $ref == *@sha256:* ]] && PINNED[${ref%@*}]=$ref; done \
  < <(docker compose --profile analytics config --images)
: > "$OUT/images.txt"
for img in "${IMAGES[@]}"; do
  if [ -n "${PINNED[$img]:-}" ]; then           # upstream: exactly the pinned image, tagged by version
    p=${PINNED[$img]}
    docker image inspect "$p" >/dev/null 2>&1 || docker pull -q "$p" >/dev/null
    docker tag "$(docker image inspect -f '{{.Id}}' "$p")" "$img"
  fi
  id=$(docker image inspect -f '{{.Id}}' "$img")
  if [ -n "$PREV" ] && awk -v d="$id" '$2 == d {f=1} END {exit !f}' "dist/oee-lab-$PREV/images.txt"; then
    file=-                                     # same content as in the previous release: upgrade.sh tags it
  else
    file=images/$(echo "$img" | sed 's/@sha256:.*//; s|[/:]|_|g').tar.zst
    docker save "$img" | zstd -q -T0 -6 -o "$OUT/$file"
  fi
  printf '%s %s %s\n' "$img" "$id" "$file" >> "$OUT/images.txt"
  printf '  %-100s %s\n' "$img" "$file"
done

echo "== configuration and tools"
cp -r nats rabbitmq clickhouse db "$OUT/"
cp tools/certs.sh tools/cert-rotate.sh tools/db-failover.sh "$OUT/tools/"
cp tools/install.sh tools/upgrade.sh "$OUT/"
cp tools/INSTALL.md "$OUT/INSTALL.md"
grep -v '^CLICKHOUSE_URL' .env.example > "$OUT/.env.example"
echo "$V" > "$OUT/VERSION"

if [ "${SCAN:-1}" != 0 ] && command -v trivy >/dev/null; then
  echo "== Trivy: HIGH and CRITICAL with a fix available"
  { echo "# trivy $(trivy --version 2>/dev/null | head -1 | awk '{print $2}'), $(date -u +%Y-%m-%d), --severity HIGH,CRITICAL --ignore-unfixed"
    for img in "${IMAGES[@]}"; do
      n=$(trivy image -q --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --format json "$img" 2>/dev/null \
          | jq '[.Results[]?.Vulnerabilities[]?] | length')
      printf '%-100s %s\n' "$img" "$n"
    done; } | tee "$OUT/scan.txt" | sed 's/^/  /'
fi

(cd "$OUT" && find . -type f ! -name SHA256SUMS | sort | xargs sha256sum > SHA256SUMS)
echo "bundle $OUT: $(du -sh "$OUT" | cut -f1), $(grep -vc ' -$' "$OUT/images.txt") of ${#IMAGES[@]} images included, $(( $(date +%s) - t0 )) s"
