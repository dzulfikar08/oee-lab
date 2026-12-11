# A "site server" for tools/airgap-test.sh: its own Docker daemon, plus the tools a Linux server
# has anyway (bash, openssl, curl, GNU coreutils). It runs on a network with no internet access.
FROM docker:29-dind@sha256:637dfe00c0d4978768f4037864ecf8cb35f7a7ca6125f588fda21846f324141f
RUN apk add --no-cache bash openssl curl coreutils jq tar
