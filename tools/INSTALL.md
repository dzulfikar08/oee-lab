# Installing the OEE lab without internet

This folder is a complete release: every image is in `images/`, nothing is downloaded. It needs
a Linux server with Docker (with Compose v2), bash, openssl and sha256sum. Copy the folder to
the server, for example to `/opt/oee-lab-<version>`, and run the installer there. The folder
stays the installation.

## One server for everything

```sh
./install.sh all
```

Dashboard: http://localhost:8080. That's the central system and plants `sg01` and `mx01`, with
their simulated machines.

## Central server and plant servers

On the central server, for the plants it serves:

```sh
HUB_NAMES="DNS:central.example.lan" ./install.sh central sg01
```

`HUB_NAMES` holds the names (or `IP:` addresses) the plant servers use to reach this one. They
go into the hub's certificate. The installer writes `handover/plant-sg01.tar`: the plant's
certificate, which is its identity on the hub. Copy it to the plant server like a password.

On each plant server:

```sh
./install.sh plant sg01 --hub tls://central.example.lan:7422,tls://central.example.lan:7432,tls://central.example.lan:7442 --certs plant-sg01.tar
```

The central system's NATS hub is three servers, on ports 7422, 7432 and 7442 of the central
server (on three machines: port 7422 of each, and their names in `HUB_NAMES`). Only outbound TCP
to those ports from the plant to the central server has to be open. The plant stores
everything on its own server, and if the link is down it sends what it stored later.

## A PostgreSQL standby

`REPLICA=1 ./install.sh central ...` adds `db-2`, a standby that follows the database. If the
database's server is lost, `tools/db-failover.sh` makes the standby the primary in one command.
It also writes again what the standby had not received yet, from the hub. `tools/db-failover.sh
status` shows which is which. Start the old one again and it follows the new primary by itself.

## Upgrading

Copy the new release folder next to the old one (an upgrade bundle has only the images that
changed) and run it there:

```sh
./upgrade.sh --from /opt/oee-lab-<old version>
```

The data stays in Docker volumes. To go back, run `./upgrade.sh --from <new folder>` in the old
folder.

## Checking a bundle

`SHA256SUMS` lists every file. The installer checks it before anything else, and checks every
image by its id after loading it. `scan.txt` lists the HIGH and CRITICAL vulnerabilities with a
fix available in each image, as of the day the bundle was made.
