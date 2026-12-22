# OEE lab

A small, working OEE system for several plants and one central system: Singapore (`sg01`, 200
machines) and Monterrey (`mx01`, 60 machines), each in its own timezone and shift calendar. At
each plant a Rust edge gateway polls the PLCs over Modbus TCP and publishes the machines'
tower-lamp changes and part counts to the plant's own NATS (a leaf node with its own
JetStream; the SMT machines speak IPC-CFX through RabbitMQ and a Rust adapter; line HMIs and
energy meters use MQTT). The central NATS pulls each plant's stream, and per plant a Rust
ingest worker writes it to the plant's own TimescaleDB database, a TypeScript reporting
service (Hono on Bun) computes OEE per hour, shift, day and week, and a SolidJS dashboard
shows each floor live and all plants side by side. Optionally, ClickHouse beside it answers
long-range and cross-plant reports straight from raw events.

It is a lab, built to try out a design, not a product.

It is written up on my blog as the [OEE lab series](https://dzulfikar.com/articles/series/oee-lab/):

1. [OEE for 200 machines, rebuilt](https://dzulfikar.com/articles/oee-lab/): versioned definitions, raw events, and power judged by the EMS.
2. [A Rust ingest, and ClickHouse beside PostgreSQL](https://dzulfikar.com/articles/oee-lab-rust-ingest-clickhouse/): one acknowledgement per batch, and the shortcut that lost a message.
3. [Four partitions, IPC-CFX and RabbitMQ Streams](https://dzulfikar.com/articles/oee-lab-partitions-cfx-rabbitmq/): splitting the stream, SMT machines over IPC-CFX, and the same workload on two brokers.
4. [Many plants on one central system](https://dzulfikar.com/articles/oee-lab-many-plants/): a NATS leaf node at every plant, one database per plant, and a synthetic plant of 20,000 machines.
5. [TLS, an offline install, and losing a server](https://dzulfikar.com/articles/oee-lab-tls-offline-failover/): making the lab fit to run at a plant.

![Live floor plan with the walk to a breakdown](docs/screenshots/floor-map.png)

## Why

Years ago I built OEE reporting for a plastics and packaging plant from tower lamps
with five colours. It worked, then the business changed its mind, as businesses do.

The first version stored states as text (`MACHINE A, WHITE, start, end`) and
pre-calculated runtime, downtime and changeover per day. Then two things happened:

- The plant changed what a colour means (which colour is "no order") and whether "no
  order" counts against OEE. The daily totals had the old meaning baked in, so the history
  had to be edited by hand, and it broke.
- Management wanted hourly, shift and weekly views. Daily totals cannot be split into hours.

The dashboard went through the usual path too: Power BI first (good for management reports,
but slow to open and refresh, and not live enough for screens on the floor), then Grafana,
then a custom WebSocket page. This lab is the version I would build today, with those
lessons designed in from the start:

1. **IDs, not strings.** Machines, lamp colours, states and products are tables. Events store IDs.
2. **Definitions are data with validity dates.** "Which state a colour means" and "how a
   state counts in OEE" are rows with `valid_from`. A change is one new row. History is
   never rewritten, and any report can be recomputed under any definition version.
3. **Raw events are never edited.** Lamp changes and part counts go into TimescaleDB
   hypertables (append-only, enforced by a trigger). Hourly rollups are built from them;
   shifts, days and weeks are built from the rollups; one OEE formula, in one place.
4. **Event-driven, not polling.** Machines push over MQTT; the dashboard gets every lamp
   change pushed over server-sent events. Nothing polls for the latest value.

Floor screens are live and event-driven. Management reporting (hour, shift, day, week)
comes from plain PostgreSQL functions and views, which Power BI or Grafana can read just as
well as this dashboard does (`bi_oee_shift_machine`, `bi_oee_day_plant`, and `calendar_hour` as a
date dimension).

## Separate apps, one contract

To mimic separate teams, the system is split into apps that share nothing but a written
contract. Each has its own folder, Dockerfile, compose service and README.

| Folder | Owner | What it is |
|---|---|---|
| [`contract/`](contract/README.md) | both | MQTT topics, NATS subjects, JSON Schemas, the asset register |
| [`machine-app/`](machine-app/README.md) | edge team | Simulates a plant's machines (`sg01`: 176 PLCs on Modbus TCP and 24 SMT machines as IPC-CFX endpoints on AMQP 1.0; `mx01`: 60 PLCs), the line HMIs (stop reasons) and the EMS meters; edge panel on :8081 (`sg01`) and :8084 (`mx01`) |
| [`nats/`](nats/) | edge and platform | The central NATS (`nats.conf`, JetStream domain `hub`) and a plant's leaf node (`leaf.conf`, JetStream domain = site) |
| [`edge-gateway/`](edge-gateway/README.md) | edge team | **Rust.** Polls the PLCs, publishes the contract's messages to JetStream through a disk outbox (store and forward) |
| [`cfx-adapter/`](cfx-adapter/README.md) | edge team | **Rust.** IPC-CFX from the SMT machines (RabbitMQ, AMQP 1.0) to the contract on JetStream |
| [`rabbitmq/`](rabbitmq/) | edge team | The CFX landing broker's configuration: exchange `cfx`, queue `oee-cfx` |
| [`ingest-worker/`](ingest-worker/README.md) | platform team | **Rust.** The ingest: consumes JetStream, validates, writes TimescaleDB; optionally feeds ClickHouse |
| [`reporting-service/`](reporting-service/README.md) | platform team | Hono v5 on Bun; owns TimescaleDB's schema; OEE API, live stream, rollups (can also ingest itself) |
| [`clickhouse/`](clickhouse/) | platform team | Optional analytics store: schema, and the OEE report computed from raw events |
| [`dashboard/`](dashboard/README.md) | floor apps team | SolidJS + TanStack Query; floor plan, OEE, losses, definitions, layout designer |

## Run it

Needs Docker (with Compose) and, for the benchmark and tests, [Bun](https://bun.sh).

```sh
cp .env.example .env                 # optional, only to change ports or the machine count
tools/certs.sh                       # once: a CA and certificates in certs/, NATS passwords in .env
# (for a site without internet: tools/bundle.sh <version>, then install.sh from the bundle; see
#  "Installing without internet")
docker compose up -d --build         # central: PostgreSQL, NATS hub (3 servers), dashboard; per plant: leaf NATS,
                                     # gateway, machines, ingest, reporting (sg01 also RabbitMQ, CFX adapter)

# Optional: six months of history for sg01 (about 7 million messages, 4 to 5 minutes here)
docker compose run --rm -T machines-sg01 bun src/backfill.ts --months 6 \
  | docker compose run --rm -T reporting-sg01 bun src/import.ts

# Optional: ClickHouse for long-range and cross-plant reports (raw events from the stream from
# now on; the backfill copies what each plant's database already has)
CLICKHOUSE_URL=http://clickhouse:8123 docker compose --profile analytics up -d
tools/clickhouse-backfill.sh
```

- Dashboard: http://localhost:8080 (all plants), http://localhost:8080/sg01/ and http://localhost:8080/mx01/ (a plant)
- Machine edge panels: http://localhost:8081 (`sg01`), http://localhost:8084 (`mx01`) (pick a machine, set its lamp, give a stop reason, cut the power, silence the EMS, watch the dashboard)
- Edge gateway status: http://localhost:8082 (`sg01`), http://localhost:8083 (`mx01`)
- API: http://localhost:8787/api/ingest/stats (`sg01`), http://localhost:8788/api/ingest/stats (`mx01`)
- NATS monitoring: http://localhost:8222 (hub), http://localhost:8223 (`sg01` leaf), http://localhost:8224 (`mx01` leaf)

Tests and checks (with the stack running):

```sh
cd reporting-service && bun install && bun test        # formula, versioning, idempotency, layouts, power, reasons
cd edge-gateway && cargo test                          # gateway: registers, windows, outbox
cd ingest-worker && cargo test                         # ingest: acknowledgement rules
cd cfx-adapter && cargo test                           # CFX to contract mapping
cd dashboard && bun install && bun test                # walking routes
cd machine-app && bun install && bun tools/handcheck.ts   # hand-checked shift through MQTT
cd reporting-service && bun bench/bench.ts             # report query benchmark
cd reporting-service && bun bench/clickhouse.ts        # PostgreSQL vs ClickHouse (analytics profile)
tools/drain-bench.sh 400000 "4 8"                      # backlog drain, by writer count
tools/outbox-replay.sh 200000                          # gateway outbox replay after an outage
tools/cfx-replay.sh 200000                             # CFX replay from RabbitMQ after an outage
tools/broker-compare.sh                                # NATS JetStream against RabbitMQ Streams and MQTT
tools/wan-cut.sh sg01 120                              # a plant loses the central network for 120 s
tools/security-check.sh                                # what NATS refuses: no TLS, no login, foreign certificates
tools/cert-rotate.sh leaf sg01                         # a plant's new certificate (also: hub, ca <name>)
tools/bundle.sh 0.1.0                                  # offline bundle in dist/ (--since <version>: upgrade bundle)
tools/airgap-test.sh install 0.1.0                     # install it on two site servers with no internet (then: upgrade, down)
tools/failover-test.sh nats                            # kill a hub server under load (db: the PostgreSQL primary;
                                                       #  needs --profile replica, the standby db-2)
tools/db-failover.sh status                            # which database is the primary (no argument: fail over)
tools/scale-test.sh 20000 300                          # one synthetic plant of 20,000 machines (profile scale)
cd machine-app && bun tools/burst.ts 100000            # ingest throughput
node tools/e2e-latency.mjs                             # machine -> dashboard latency, sg01 (needs Playwright; ONLY=SMT for CFX machines)
node tools/screenshots.mjs                             # README screenshots (adds one definition)
```

## CI

GitHub Actions (`.github/workflows/ci.yml`) on every push and PR:

- the three Bun apps: `bun check`, `bun lint` (rules in `bunfig.toml`), the dashboard tests and build;
- reporting-service tests against a TimescaleDB service container;
- the three Rust services: `cargo clippy` and `cargo test`;
- `bun audit` and `cargo audit` on dependencies, and a gitleaks secret scan over the whole history.

Benchmark and tooling code (`reporting-service/bench`, `machine-app/tools`, `tools/`) is left out of lint, as it was measured.

## Event flow

```mermaid
flowchart LR
  subgraph plant["plant sg01 (its own network; mx01 the same, without CFX)"]
    sim["176 simulated PLCs<br/>Modbus TCP"]
    smt["24 SMT machines<br/>IPC-CFX"]
    hmi["line HMIs<br/>stop reasons"]
    emsn["EMS meters<br/>6 feeders"]
    gw["edge-gateway (Rust)<br/>poll 50 ms, SQLite outbox"]
    rmq[("RabbitMQ 4<br/>queue oee-cfx")]
    cfxa["cfx-adapter (Rust)"]
    subgraph leaf["NATS leaf, JetStream domain sg01"]
      mqtt["MQTT :1883"]
      pst[("streams PLANT_0..3<br/>oee.0..3.v1.sg01.>, by machine")]
    end
  end
  subgraph central["central"]
    subgraph hub["NATS hub, JetStream domain hub"]
      ingest[("streams OEE_SG01_0..3<br/>each sources its partition")]
      dlq[("stream OEE_DLQ<br/>oee.dlq.>")]
      live[("stream OEE_LIVE_SG01<br/>last per machine")]
    end
    consumer["ingest-sg01 (Rust)<br/>validate, batch, write, ack"]
    subgraph rep["reporting-sg01"]
      refresher["rollup refresher"]
      api["Hono API + SSE"]
    end
    db[("PostgreSQL + TimescaleDB<br/>database oee_sg01<br/>(oee_mx01 beside it)")]
    ch[("ClickHouse (optional)<br/>raw events of all plants")]
    dash["dashboard :8080<br/>/sg01/, /mx01/, / all plants"]
  end

  sim -- "Modbus TCP registers" --> gw
  smt -- "AMQP 1.0" --> rmq --> cfxa
  gw -- "JetStream publish, confirmed by the plant" --> pst
  cfxa -- "confirmed, then accepted in RabbitMQ" --> pst
  hmi -- ".../machine/reason" --> mqtt
  emsn -- "oee/v1/sg01/energy/ems/feeder/power" --> mqtt
  mqtt --> pst
  pst -- "leaf connection (the WAN)<br/>sourced, resumes after an outage" --> ingest --> consumer
  consumer -- "invalid" --> dlq
  consumer -- "insert ... on conflict do nothing" --> db
  ingest -- "live path: ordered consumer,<br/>beside the ingest" --> api
  consumer -- "committed: counts, archive watermark" --> api
  api -- "lamp and power states" --> live --> api
  ingest -- "second consumer" --> ch
  refresher --> db
  api -- "SQL functions" --> db
  api -- "long-range reports" --> ch
  api -- "server-sent events" --> dash
```

1. A machine changes colour. Its PLC records the colour, the time and a change counter; the
   edge gateway sees the counter move on its next poll (every 50 ms), writes the message to its
   disk outbox and publishes `oee.v1.sg01.moulding.im-l1.IM-001.state` to the plant's NATS.
   That server maps it to one of four partitions by machine (`oee.2.v1.sg01....`,
   [`nats/leaf.conf`](nats/leaf.conf)), and the partition's stream `PLANT_2` stores and
   confirms it. The confirmation never crosses the WAN. (`PLANT` keeps subjects of any other
   shape, to be dead-lettered centrally.)
2. The central NATS sources each partition into its own stream, `PLANT_2` into `OEE_SG01_2`,
   over the leaf connection. If the link is down, the plant keeps storing and the hub picks up
   where it stopped. The four are stored, sourced and delivered in parallel; one machine is
   always in the same one, so its messages stay in order.
3. The plant's ingest worker validates each message against the contract's JSON Schema,
   resolves codes to IDs, writes the batch to the plant's database in one transaction and only
   then acks. A crash before the ack means redelivery; the primary key `(machine_id, ts, seq)`
   makes that a no-op. Anything invalid goes to `oee.dlq.sg01.<reason>` with the error in headers.
4. At the same time, the plant's reporting service reads the same streams for the floor screen
   (the live path, [`livepath.ts`](reporting-service/src/livepath.ts)): an ordered consumer, no
   acks, the same contract and the same message-to-row mapping as the writer. It shows a lamp,
   power or stop-reason change as soon as it arrives, whether or not the database has it yet,
   and publishes it to `oee.live.v1.sg01.<machine>`. The `OEE_LIVE_SG01` stream keeps the last
   one per machine, so a restarted service starts with a full picture. The worker's notice of
   what it committed (`oee.internal.sg01.committed`) moves the archive watermark and the shift
   counts, which are sums: only the database's primary key tells a redelivered count from a new one.
5. The API keeps that picture in memory and pushes each change to every dashboard on that
   plant's page over SSE. The dashboard writes it into the TanStack Query cache; only the
   changed tile re-renders.
6. Shortly after each write, the hourly rollups are brought up to date and the dashboard is
   told; report queries on screen refetch.


## Many plants, one central system

Each plant runs on its own, and the central system has one of everything per plant.

| Where | Per plant | Shared |
|---|---|---|
| At the plant (its own network) | machines, edge gateway, NATS leaf node with its own JetStream domain (streams `PLANT_0..3`, four partitions by machine, and `PLANT` for the rest); `sg01` also RabbitMQ and the CFX adapter | |
| Central | streams `OEE_<SITE>_0..3` and `OEE_<SITE>` on the hub (each sources its plant stream), database `oee_<site>`, ingest worker, reporting service | PostgreSQL server, NATS hub, ClickHouse, dashboard |

- **One database per plant.** The schema, the report SQL and the rollups stay exactly as they
  were for one plant; a plant's load cannot slow another; more plants means more databases,
  then more servers. The plant's timezone and shift calendar live in its own database:
  `sg01` starts its production day at 06:00 Singapore time, `mx01` at 07:00 Monterrey time,
  and every report and the dashboard follow the plant's own calendar. What spans plants goes
  to ClickHouse: raw events of all plants in shared tables with a `site` column, and each
  plant's master data, definitions and calendar read live from its own database (a ClickHouse
  database `oee_<site>` that the plant's reporting service sets up).
- **A leaf node per plant.** Gateway, CFX adapter and MQTT devices publish to the plant's NATS
  and get their confirmation from it, so the WAN is never in the publish path. The hub sources
  each plant's stream; a broken link only delays it.
- **Dashboard.** `/` shows all plants (OEE of the production day and the shift so far, in
  each plant's calendar, and machines running now, one `/api/<site>/summary` per plant);
  `/<site>/` is the plant's floor, counts and reports, with times in the plant's timezone.
- Adding a plant: its asset register (`contract/tools/gen-assets.ts`), its services in
  `docker-compose.yml` and an entry in the dashboard's `PLANTS`.

**Lamp change to floor plan** (`tools/e2e-latency.mjs`, 3 runs of 100 per row): the leaf and
the sourcing add nothing measurable.

| | p50 | p95 | before, one plant |
|---|---:|---:|---:|
| `sg01`, machines polled by the gateway | 76–80 ms | 99–113 ms | 77–87 / 110–148 ms |
| `sg01`, CFX machines | 38–61 ms | 51–101 ms | 42–47 / 63–126 ms |
| `mx01`, machines polled by the gateway | 75–77 ms | 92–97 ms | |

**WAN cut** (`tools/wan-cut.sh`): the plant's leaf node is disconnected from the central
network while the plant keeps running.

| Run | Cut | Messages the hub missed | Hub caught up after the link was back | Plant and hub streams after |
|---|---:|---:|---:|---|
| `sg01`, default pings | 120 s | 651 | 44.4 s | equal |
| `sg01`, 10 s pings | 120 s | 702 | 2.1 s | equal |
| `sg01`, 10 s pings | 120 s | 592 | 42.3 s | equal |
| `mx01`, 10 s pings | 60 s | 88 | 47.9 s | equal |

Nothing was lost or doubled, and nothing at the plant had to buffer: the gateway's outbox
held at most one message and the CFX queue stayed empty, because the plant's own JetStream
kept confirming. The delay after the link comes back is the hub's retry schedule for a source
that failed (it backs off while the link is down), not the transfer: the missed messages
arrive in well under a second once it retries. A dropped link that does not close (half-open
TCP) was only noticed when the leaf reconnected, so both sides now ping every 10 s
(`ping_interval`, 3 missed = dead).

**Outage replay at one plant** (`tools/outbox-replay.sh`, 200,000 messages, 3 runs each):

| Streams per plant | Outbox empties into the plant's NATS | End to end, into the database | Leaf | Hub |
|---|---:|---:|---:|---:|
| One at the plant, one centrally | 21,500–22,300/s | 11,900–12,300/s | 1.1 cores | 1.7 cores |
| Four partitions at the plant, four centrally (now) | 19,600–24,900/s | **19,400–24,000/s** | 1.0–1.3 cores | 2.2–2.7 cores |

With one stream per plant, a plant replayed at about half of what the four partitions of the
one-plant lab did (23,000–25,800/s), so the partitions came back inside each plant: the plant's
NATS maps each machine to one of four streams, and each has its own central stream that
sources it. A WAN cut with the partitions (60 s, `sg01`) behaved like the runs above: 533
messages behind, caught up 40.7 s after the link was back (the retry schedule again), plant
and hub equal after.

**Scale test** (`tools/scale-test.sh`): one synthetic plant (`contract/tools/gen-load-plant.ts`,
profile `scale`) of N machines through its own leaf, the hub, its ingest and its database, at
about 0.072 messages/s per machine (a part count every 15 s, a lamp change every 3 minutes on
average, power every minute per feeder; the lab's plants measure about 0.065). Steady state
over 4 minutes, CPU in cores; the database column is this plant's share over the other plants'
baseline.

| Machines | Messages/s | PostgreSQL | Ingest | NATS hub | Leaf | Rollup refresh p50 / p95 | Ingest behind at end |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 5,000 | 361 | 0.29 | 0.09 | 0.13 | 0.05 | 154 / 400 ms | 0 |
| 10,000 | 723 | 1.00 | 0.21 | 0.21 | 0.08 | 447 / 627 ms | 0 |
| 20,000 | 1,446 | 1.74 | 0.48 | 0.34 | 0.12 | 715 / 1,089 ms | 0 |

With 20,000 machines the plant-wide hourly report took 34–55 ms and the summary 42 ms. The
test found two bugs that one plant of 200 machines never showed:

- **Reports by machine** joined on `c.m is not distinct from t.m`, which PostgreSQL cannot
  hash: it matched on the time bucket only and compared machines pair by pair. An hour's
  report for 20,000 machines took 18.4 s and threw away 325 million rows. The same join on
  `coalesce(m, -1)` takes 0.83–0.87 s and gives the same rows (`sg01`'s 30-day report by
  machine compared row by row) (migration 013).
- **Machine ids ran out.** The asset loader ran `insert ... on conflict do nothing` on every
  start, and a conflicting insert still takes a number from the id sequence. Ids are
  `smallint`: `sg01` had used 32,600 of 32,767 for 200 machines and would not have started
  after a few more restarts. The loaders now insert only missing rows, a migration (012) reset
  the sequences, and a test checks that reloading takes no ids. And ids are now `integer`
  (migration 014), so a plant database is no longer capped at 32,767 machines.

**Many people watching** (`tools/viewers-test.sh`, simulated dashboard viewers of `sg01`, 120 s
per run, the database's idle baseline 0.12–0.14 cores). Every viewer holds the event stream;
report viewers open the OEE page (shift trend and machines, 7 days) or Losses (24 hours and a
line's timeline), half each, and refetch after a rollup notice, at most every 15 s, as the
dashboard does. Floor viewers only hold the stream. Without the shared report cache, every
viewer ran its own queries:

| Viewers (reports + floor) | Report cache | PostgreSQL | Report requests answered | p50 / p95 | Failed |
|---|---|---:|---:|---:|---:|
| 50 + 200 | off | 8.38 cores | 207 | 30.5 / 53.9 s | 12 |
| 50 + 200 | on | 1.15 cores | 766 | 28 / 57 ms | 0 |
| 200 + 200 | off | 8.67 cores | 46 | 24.2 / 55.3 s | 353 |
| 200 + 200 | on | 1.20 cores | 2,978 | 68 / 180 ms | 0 |

Fifty people on report pages took the whole laptop. One report did most of it: the Losses
page's failure log (`failure_events`) looks up the lamp change before each of about 50,000
stop reasons a day one by one, 6.3 s for 24 hours of `sg01`; the shift trend takes 55–58 ms, the
machines over 7 days 0.2–0.9 s, the timeline 0.1 s. With the cache (`reporting-service/src/cache.ts`)
a report runs once at a time however many people watch, and after a rollup viewers get the
previous result while one recomputation runs: the database cost stays at about one core
(mostly recomputing that failure log after each rollup) whether 50 or 200 people watch. The
failure log itself is next. Without the cache, requests waited about a minute and then failed.

Live viewers cost little: each holds one event stream from the service's in-memory board, no
database query per viewer; 400 streams took the dashboard server 0.12 cores. The first run with
400 found a limit instead: Bun's `fetch` holds at most 256 requests at once by default, every
stream the dashboard forwards is one, so viewers 257 to 400 got no live board. The dashboard
now raises it (`BUN_CONFIG_MAX_HTTP_REQUESTS`).

How many machines, then. Per plant database, ids no longer set a limit: they are `integer`
(2.1 billion), not `smallint` (32,767). At 20,000 machines this laptop's PostgreSQL spent
1.74 cores and a rollup refresh took 0.7 s, so one plant of that size is comfortable; the next
limit for a single large plant is the replay after a long outage: 10 hours of 20,000 machines
is about 52 million messages, 36–45 minutes at 19,400–24,000/s (72 minutes with one stream per
plant). Across plants, the database cost was about 0.06–0.1 cores per
1,000 machines; if it stays that linear (not measured beyond 20,000 machines and 3 plants), a
PostgreSQL server with 16 cores for this would carry roughly 150,000 machines, before reports
and BI queries take their share.

ClickHouse with the plants' data (`tools/clickhouse-backfill.sh`, then the report from both
sources through each plant's API): `sg01` over 25 days by day and by machine, and `mx01` over
its first hours, gave the same rows, the same good count (8,206,639 for `sg01`) and OEE equal
to within 1e-16.

## Security: TLS and logins on NATS

The first version of the lab had none: the plant's NATS talked to the hub in plain text, and
anyone on either network could publish. Now, in IEC 62443 terms, each plant is a zone, the
central system is a zone, and the WAN link between a plant's NATS and the hub is the conduit:

| Where | Before | Now |
|---|---|---|
| Plant NATS to hub (WAN, port 7422) | plain TCP, anyone | mutual TLS. The plant's client certificate is its identity: `CN=leaf-<site>` must be listed in `nats/nats.conf` |
| Central services to hub (port 4222) | plain TCP, no login | TLS, a login per service (`ingest`, `reporting`, `admin` for tools) |
| Plant clients and MQTT devices (port 4222, 1883) | no login | a login per kind (`gateway`, `cfx`, `devices`, `admin`), plain TCP: PLCs, line HMIs and meters often can't do TLS, and the plant network is its own zone |

The link is outbound from the plant: the hub never connects into a plant network.
`tools/certs.sh` makes a CA, the hub's server certificate and one client certificate per plant,
one folder per machine with only what that machine needs (`certs/hub/`, `certs/plant-<site>/`,
`certs/clients/`; the CA's key in `certs/ca/` is never mounted), and random passwords in `.env`.
Compose refuses to start without them.

`tools/security-check.sh` checks 18 cases, all passing. Refused:
- a client without TLS on the hub, even with the right password;
- no login, a wrong password, or another zone's login (a plant's login on the hub, the hub's at
  a plant), and MQTT without a login;
- a NATS server joining the hub as a plant with a certificate from another CA, with one from the
  lab CA for a plant the hub doesn't list, without a certificate, or (after a CA switch) with a
  certificate from the retired CA.

**What it cost.** Nothing measurable here. The laptop was busy with other work during the
baseline, so the rate varies a lot from run to run. NATS CPU time per message varies much less,
which makes it the better comparison:

| 200,000-message outbox replay, sg01 | Runs | Messages/s, end to end | NATS CPU per message (hub and plant) |
|---|---:|---:|---:|
| No TLS, no logins | 5 | 10,835–20,879 | 167–184 µs |
| Mutual TLS on the WAN link, TLS to the hub, logins | 3 | 18,443–21,243 | 178–179 µs |

A 400,000-message drain (through the plant's NATS and back) ran at 12,112–15,294 messages/s
before and 13,443–15,178 after. A 60 s WAN cut with TLS: the hub was 541 messages behind,
caught up 46 s after the link came back (40.7 s before, the same retry schedule), and plant
and hub held the same messages.

**Changing certificates.** `tools/cert-rotate.sh` does it on the running lab and measures it
(each plant's link sampled every 0.2 s, the gateway's outbox, the dashboard API):

| | How | Longest without a WAN link | Gateway outbox at most | Lost or doubled | Hub TLS/login errors |
|---|---|---:|---:|---:|---:|
| New hub certificate | reload (SIGHUP) | 0 s | 0 | 0 | 0 |
| New certificate for plant `sg01` | restart the plant's NATS | 0.9 s | 7 | 0 | 0 |
| Every certificate to a new CA (a customer's own), 19 s | trust both, new plant and hub certificates, trust only the new | 1.2 s (`sg01`), 1.9 s (`mx01`) | 5 | 0 | 0 |

A plant's NATS has to restart for a new client certificate: a reload re-reads the file but
keeps using the old certificate for the WAN link. During the CA switch the dashboard API missed
3 of 113 samples, while the reporting service restarted to load the new trust list. After the
switch, both plants reconnected from scratch to a hub that trusts only the new CA. Two things
went wrong while building this. A certificate mounted as a single file stayed the old one in the
container, because the tool replaces the file; so each machine now gets a folder. And the Rust
services had two TLS crypto libraries compiled in, so rustls refused to pick one and the ingest
panicked on its first TLS connection; it now selects `ring` at startup.

**Not done yet.** Every plant's login can still publish any subject on the hub's account, so
plants are not isolated from each other (next: an account per plant, or per-subject
permissions). MQTT has no TLS. PostgreSQL, ClickHouse and RabbitMQ still use the lab's default
passwords, and the dashboard and API have no login. ClickHouse is still one instance (the hub and
PostgreSQL no longer are: see "Losing a central server").

## Installing without internet

Plants often have no internet, and a release has to reach them some other way. `tools/bundle.sh`
builds an offline bundle on the connected side, and the site installs and upgrades from it with one
command per server.

- **Pinned.** Every upstream image (TimescaleDB, NATS, RabbitMQ, ClickHouse) and every base image
  in the Dockerfiles is pinned by digest. Before this, the lab ran `timescaledb:latest`.
- **The bundle.** It holds:
  - one zstd file per image (`docker load` reads them as they are);
  - a release compose file with no build steps that never pulls;
  - the configuration the services mount, and the install tools;
  - a Trivy scan;
  - `SHA256SUMS`.

  The installer checks the bundle, and after loading it checks every image by its id. An upgrade
  bundle (`--since <previous>`) carries only the images whose content changed.
- **Roles.** `./install.sh central sg01` sets up the database, hub, ingest, reporting service and
  dashboard. It makes the CA and writes `handover/plant-sg01.tar`, the plant's certificate. On the
  plant's server, `./install.sh plant sg01 --hub tls://<central>:7422 --certs plant-sg01.tar` loads
  only the plant's images. `./install.sh all` puts everything on one server. The plant's NATS no
  longer waits for the hub to start, so a plant starts without its WAN link.
- **Upgrades.** `./upgrade.sh --from <old folder>` takes over the settings, logins, certificates and
  role. The services run through a stable path (`/opt/oee-lab`, a link to the release folder), so an
  upgrade recreates only what changed, plus any service whose mounted configuration changed.

`tools/airgap-test.sh` tests it on two "site servers". Each has its own Docker daemon, and they are
joined by a network with no route out: DNS to the outside fails, and `docker pull` fails. Each gets
only the bundle files its role needs:

| | Central server | Plant `sg01` server |
|---|---:|---:|
| Bundle copied (0.1.0, full: 1.2 GB with ClickHouse) | 937 MB | 216 MB |
| Fresh install, 1 command, 3 runs | 51–70 s | 35–40 s |
| Upgrade 0.1.0 to 0.2.0 (304 MB bundle, 6 of 10 images) | 11 s | 19 s |

After the install, the plant's events reached the central database within a second. During the
upgrade, the dashboard API (probed every 0.25 s) failed for 2.1 s, while the reporting service and
the dashboard were replaced. The gateway's outbox held at most 193 messages, and the hub had every
message the plant stored (866 of 866). After restarting both servers, as after a power cut, every
service came back by itself and data flowed again.

Release 0.2.0 is a security patch. The base images' packages are upgraded in the six images built
here, and Trivy's count of HIGH and CRITICAL vulnerabilities with a fix available went to 0:

| Images | 0.1.0 | 0.2.0 |
|---|---:|---:|
| Rust services (Debian base): gateway, ingest, CFX adapter | 16 each | 0 |
| Bun services (Alpine base): reporting, dashboard, machines | 7 each | 0 |
| Upstream, as published: TimescaleDB, NATS, RabbitMQ, ClickHouse | 43, 7, 7, 2 | the same |

**What only a fresh install showed.** None of these appeared in the lab, which had been upgraded
step by step since day one:
- On an empty database, migration 014 dropped the hourly aggregate while TimescaleDB's background
  job (registered by migration 010 seconds earlier) was refreshing it: `tuple concurrently deleted`.
  A migration that fails that way now runs again (it is one transaction).
- PostgreSQL's image sets itself up first, refusing TCP connections while already passing
  `pg_isready`. The reporting service connected in that gap and exited, five times. It waits now.
- `docker compose up --wait` gives up at the first unhealthy state and leaves dependents unstarted.
  The installer gives services two minutes to settle and starts the rest.
- The ingest's `restart: on-failure` is not applied when Docker itself starts. After a server
  restart it stayed down. It is `unless-stopped` now, like everything else.

**And what the upgrade measurements showed.** The first upgrade took the dashboard API down for
17.3 s and recreated the hub and the plant's NATS too, because each release folder gives every
mount a new path. With the stable path it was down for 11.9 s, and only the changed services were
recreated. The remaining 10 s was Docker waiting to stop the dashboard. The dashboard and the
gateway run as PID 1 in their containers with no SIGTERM handler, so they ignored the signal until
Docker killed them. Both now stop in about a second, and the API is down for 2.1 s.

**Not done yet.** The upstream images' vulnerabilities are their makers' to fix: the next releases
of those images, pinned and scanned the same way. There is no rollback test yet. Nothing
signs the bundle; `SHA256SUMS` catches damage, not a forged bundle.

## Losing a central server

Plants keep running without the centre (they store and send later), but without the centre
nobody sees a report. Two central parts can now be lost without losing data:

- **The NATS hub is three servers** (`nats`, `nats-2`, `nats-3`, one cluster, mutual TLS on the
  routes between them). Each central stream has a copy on all three (`HUB_REPLICAS=3`), a Raft
  group that goes on while two have it. Plants list all three hub addresses as leaf remotes, and
  the central services list all three too.
- **PostgreSQL has a standby** (`db-2`, profile `replica`), fed by streaming replication. The
  services' database URLs name both servers with `target_session_attrs=read-write`, so they write
  to whichever is the primary now. [`tools/db-failover.sh`](tools/db-failover.sh) promotes the
  standby in one command.

Promotion is a command, not automatic. With two database servers and no third vote, a server
that promotes itself when it stops hearing the other is how a network split gets two primaries.
Roles live in each server's data and change only through the tool
([`db/start.sh`](db/start.sh)):

1. It fences the old primary: stops it if it still runs, and leaves `oee.rejoin` in its data.
2. It stops the ingest workers, notes the last commit the standby received, and promotes it.
3. It replays each plant's central streams from two minutes before that commit. Replication is
   asynchronous, so the old primary may have committed what the standby never got. The hub still
   has those messages, and the ingest's writes are idempotent (`on conflict do nothing`): what the
   new primary already has costs a lookup, not a row.
4. It starts the ingest workers again.

When the old primary starts again it finds `oee.rejoin`, rewinds to the new primary's history
(`pg_rewind`, or a full copy if that fails) and follows it. Without the file it would come back as
a second primary.

[`tools/failover-test.sh`](tools/failover-test.sh) kills a server while both plants run. It probes
the dashboard API, the sg01 gateway's outbox and the ingest's progress every 0.25 s. It ran on a
separate, fresh stack on the same laptop, so "a server" here is a container: this shows what the
software does, not what three machines in three racks would do.

| Killed | Dashboard API | Longest pause in writing | Gateway outbox | Afterwards |
|---|---|---:|---:|---|
| The hub server that was the cluster's leader, led 3 of sg01's 5 streams and held sg01's link | 0 of 273 probes failed | 8.6 s | 0 | plant and hub agree: 5,877 and 2,026 messages |
| The PostgreSQL primary, then `db-failover.sh` | 0 of 166 failed | 14.1 s | 1 | 0 rows lost, old primary following in 9 s |

The database pause starts when the primary dies and ends when the new one takes writes. It
includes the 13.3 s the tool took, not the time someone takes to notice and run it. "0 rows lost"
is a check, not an assumption. The plants are cut off from the hub so nothing new arrives, every
message since the test began is written again, and the ingest counts the rows that adds. Each run
added 0. In the first run, the old primary's log showed it had committed WAL the standby never
received (the timeline forked before its last record), which is the case the replay is for.

**What the first runs found.** `pg_rewind` refused the old primary: before rewinding, it replays
a server that was killed in single-user mode, without the server's options, and that run wrote
`wal_log_hints = off` into the control file. `db/start.sh` now does that recovery itself, with the
option. Next, `pg_rewind` could not find the WAL back to the checkpoint before the fork, because that
recovery's checkpoint had recycled it, so the servers keep 1 GB of WAL now (`wal_keep_size`). And
`docker compose start` for the ingest started the fenced old primary too, as a dependency. The
marker made it rewind rather than come back as a primary, and the tool now starts the containers
directly. The first failover took 45 s: the ingest workers, stuck retrying a batch against the
dead server, ignored the stop request for 10 s each. They are stopped at once now.

**Moving an existing hub to three servers.** The new cluster does not adopt the single server's
streams: they are made again and source the plants from the start. The plants keep 7 days, like
the hub, so nothing is missing, and the ingest reads those 7 days again with nothing doubled. On
the lab that meant re-reading the week's backlog once.

**On one machine** the three hub servers and the standby guard against a server process or its
disk failing, not against the machine. In production they run on three machines (the standby on a
second one); `install.sh central` with `REPLICA=1`, and plants given all three addresses
(`--hub tls://a:7422,tls://b:7422,tls://c:7422`).

**Not done yet.** No measured restore from a backup. No test of `upgrade.sh` from 0.2.0 to the
three-server hub through a bundle. ClickHouse's PostgreSQL tables still name `db` only.

## Data model

```mermaid
erDiagram
  plant ||--o{ area : has
  area ||--o{ line : has
  line ||--o{ machine : has
  machine ||--o{ machine_product : makes
  product ||--o{ machine_product : "ideal cycle"
  lamp_color ||--o{ color_state_map : "valid_from"
  machine_state ||--o{ color_state_map : means
  machine_state ||--o{ state_oee_rule : "valid_from"
  machine ||--o{ lamp_event : "raw, hypertable"
  machine ||--o{ part_count : "raw, hypertable"
  lamp_event ||--o{ lamp_hourly : "rolled up"
  part_count ||--o{ part_count_hourly : "continuous aggregate"
  calendar_hour ||--o{ lamp_hourly : "shift, day, week"
  feeder ||--o{ machine : feeds
  feeder ||--o{ power_event : "raw EMS, hypertable"
  supply_status ||--o{ supply_state_map : "valid_from"
  power_event ||--o{ lamp_hourly : "supply status"

  lamp_event { int machine_id PK; timestamptz ts PK; bigint seq PK; smallint color_id; int product_id }
  part_count { int machine_id PK; timestamptz ts PK; bigint seq PK; int product_id; int window_s; int good; int reject; int rework }
  color_state_map { bigint version PK; smallint color_id; smallint state_id; timestamptz valid_from; text reason }
  state_oee_rule { bigint version PK; smallint state_id; time_class time_class; timestamptz valid_from; text reason }
  lamp_hourly { int machine_id PK; timestamptz hour PK; smallint color_id PK; smallint supply_id PK; float seconds; int entries }
  power_event { int feeder_id PK; timestamptz ts PK; bigint seq PK; smallint supply_id }
  calendar_hour { timestamptz hour PK; date production_date; smallint shift_no; timestamptz shift_start }
```

| Layer | Where | Notes |
|---|---|---|
| Master data | plain tables | plant, area, line, machine, product, ideal cycle per machine and product |
| Definitions | plain tables, append-only | `color_state_map` (colour → state), `supply_state_map` (EMS power-loss cause → state), `state_oee_rule` (state → run / loss / planned) |
| Raw events | hypertables, compressed after 14 days | `lamp_event`, `part_count`, `power_event` (EMS); append-only trigger |
| Hourly rollups | `lamp_hourly` (hypertable, compressed after 7 days), `part_count_hourly` (continuous aggregate) | Stored per **colour and supply status**, not per state |
| Calendar | `calendar_hour` | Hour → production date, shift (06:00, 14:00, 22:00 Singapore time), week |
| Reports | SQL functions `oee_report`, `loss_by_state`, `state_timeline`; BI views | One formula: `oee_metrics()` |

Ids of master data (machine, line, area, product, feeder, reason) are `integer`; lamp colours,
states and supply states are small fixed sets and stay `smallint`. They were all `smallint`
until migration 014, which capped a plant at 32,767 machines. A database with history needs
[`tools/widen-ids.sh`](tools/widen-ids.sh) first: TimescaleDB cannot change a column type in
compressed chunks, so it rebuilds the raw hypertables chunk by chunk with the ingest stopped
(the events wait in the streams). For `sg01` (6.3 GB) that took 8 minutes;
the ingest then caught up in about a second.

**Why lamp time is rolled up per colour.** A colour is a fact; what it means is a
definition. Rolling up colours keeps the rollups valid whatever the definitions say, so a
definition change never needs a rebuild. Definitions are applied when reading: a join of the
hourly rows with a handful of definition rows.

**Why `lamp_hourly` is not a continuous aggregate.** A lamp state lasts until the next
event, so durations need `lead()`, a window function, which continuous aggregates do not
support. The ingest marks touched hours dirty in the same transaction as the insert, and
a refresher recomputes exactly those hours (and the open hour) from raw events. Part counts
are a plain sum, so they are a continuous aggregate.

**The formula** (`oee_metrics` in `db/migrations/002_functions.sql`, used by every report):

```
planned time  = run time + unplanned stops          (planned stops are excluded)
Availability  = run time / planned time
Performance   = Σ(produced × ideal cycle time) / run time      (produced = good + scrap + rework)
Quality       = good / produced                                (ISO 22400: GQ / PQ)
OEE           = A × P × Q                            (= Σ good × ideal cycle / planned time)
```

Plant and multi-machine figures sum the components first and then apply the formula; they
never average percentages.

## Definition versioning

Every change to a definition is a new row in `color_state_map` or `state_oee_rule`. Both
tables share one sequence, so the row's `version` is a global definition version.

- **`valid_from` is event time.** A row applies to lamp time from that hour on, until
  the next row for the same colour (or state). It must be on the hour, because rollups are hourly.
- **`version` is record time.** "Definitions as of version N" means: pretend rows above N
  do not exist. Every report takes an optional version, so any number can be reproduced.

So there are two kinds of change, and both leave the raw data alone:

| Change | Example | Effect |
|---|---|---|
| From now on | "From today, white means no order" (`valid_from` = this hour) | Past reports keep their numbers under every version |
| Restatement | "White always meant no order" (`valid_from` in the past) | Latest reports change for the restated period; asking for the previous version still returns the old numbers |

The tests check exactly this (`reporting-service/test/oee.test.ts`). The definitions screen
shows the effect: the same 14 days of plant OEE, Availability and Performance under the
previous and the latest version. In the screenshots the change is a classic OEE debate,
"minor stops are a Performance loss, not an Availability loss", backdated a week: Availability
rises about 5 points, Performance drops about 6, and OEE does not move, because planned time
is the same. Days before the change are untouched.

| Before | After a backdated change |
|---|---|
| ![Definitions before](docs/screenshots/definitions-before.png) | ![Definitions after](docs/screenshots/definitions-after.png) |

## Floor plan and walking routes

A wall of cards says *which* machine is down, not *where* it is. The floor view is a plan of
the hall: every machine where it stands, the walkways people use, and red lamps filled red.
Beside it, the breakdowns, longest first; picking one draws the walk from a start point
(maintenance, an entrance, the spare parts store) along the walkways, with the distance.
The card view is still there under "Lines".

The plan comes from the **layout designer** (`#/layout`): drag machines into place on a 0.5 m
grid (turn, resize), draw walkways (straight by default, corners snap to other walkways),
outline halls, place start points, undo and redo, then save with a note. Each save is a new
revision (append-only, like the definitions); every floor screen redraws as soon as it is
saved. The first layout is generated from the asset register, so the map works before anyone
draws anything. Routes are shortest paths on a graph built from the walkways, where crossings
and T-junctions become nodes (`dashboard/src/layout/route.ts`, with tests).

![Layout designer](docs/screenshots/layout-editor.png)

## Count board: good, scrap and rework, live

For the people on the line the question is simpler than OEE: are we on target this shift, and
how much is scrap or rework? The **Counts** view is the electronic count board: per line (and
per machine, one click further) for the current shift, the target to date, good parts, the
difference, how much of the target is achieved, scrap, rework and the quality ratio.

![Count board](docs/screenshots/counts.png)

- **Quantities follow ISO 22400-2:** good (GQ, right the first time), scrap (SQ) and rework (RQ);
  produced quantity PQ = GQ + SQ + RQ; quality ratio = GQ / PQ. A reworked part counts as a
  quality loss in OEE even if it is good later. Rework travels from the PLC (its own counter
  register) through the gateway and the contract (an optional `rework` field) to the rollups.
- **Target to date** = planned production time so far ÷ ideal cycle × target OEE (60 %, a plant
  setting). Good quantity equals OEE × planned time ÷ ideal cycle, so this is what the plan
  expects by now; planned time comes from the rollups, so it already follows the definitions
  and the EMS (no target is set for time without power or without orders, if those are planned).
  A plant with a production schedule would take the planned quantity from the ERP instead.
- **Live:** the reporting service keeps running totals for the shift, seeded from the database
  at start and at every shift change, updated on every committed count, and pushed to the
  browsers once a second. Counts arrive per 15-second window from the gateway.

## Stop reasons, coded to standards

A lamp says *that* a machine stopped; operators say *why*. Reasons are entered on the line HMI
(the edge panel's form here) during or after the stop, and published as
`oee/v1/{site}/{area}/{line}/{machine}/reason`. A later entry for the same stop replaces the
earlier one; maintenance typically adds the cause after the repair.

The codes follow two standards, so the history is usable for reliability engineering and
predictive maintenance later rather than a home-made list:

- **ISO 22400-2** (KPIs for manufacturing operations management): every reason belongs to one
  time element: ADOT (actual unit down time), AUST (setup), ADET (delay) or PDOT (planned down
  time). The OEE here is the same model: Availability = APT / PBT.
- **ISO 14224** (reliability and maintenance data): failures carry the failure mode (e.g. `ELU`
  external leakage, utility medium), the failure mechanism (e.g. `1.1` leakage, `2.4` wear) and,
  once known, the failure cause (e.g. `3.4` expected wear and tear), plus the maintainable item
  (the part that failed).

The plant's catalogue (`contract/reasons/catalogue.json`) maps 21 reasons to these codes as
defaults the operator can change; the JSON Schema only accepts codes from the standards. It
lists only codes I could confirm from public sources (failure mechanisms 1.x, 2.x, 4.0–4.4, 5.1,
5.3, 6.3, 6.4, causes 1.1–4.2, and the common failure modes); the instrument mechanisms (3.x)
are left out until checked against the standard itself.

Reasons never change OEE: the lamp and the EMS decide how time counts. They are a dimension
of the hourly rollup, so the Losses page shows lost time by reason, with the share that has no
reason (often the biggest bar, which is itself worth knowing), and failures by ISO 14224
mechanism. **Download the failure log** gives one CSV row per failure (machine, start,
duration, mode, mechanism, cause, part): the input a reliability or predictive-maintenance
model needs. In the simulation each machine has a weak spot that keeps failing; that is the
pattern such a model should find.

A reason names its stop by the stop's start time. Panels and gateways do not share a clock to
the millisecond, so a reason belongs to the machine's latest lamp change at or before
`stop_ts + 5 s`.

![Losses by reason and ISO 14224 mechanism](docs/screenshots/losses.png)

## The edge gateway, in Rust

The machines do not publish MQTT themselves. Like real ones, they are PLCs with a Modbus TCP
register image (lamp, product, part counters, time of the last lamp change, a change counter),
and an edge gateway written in Rust polls them every 50 ms, builds the contract messages and
publishes them through a SQLite outbox. A message leaves the outbox only on the broker's
PUBACK; after a reconnect everything unacknowledged goes out again. Details and the register
map: [`edge-gateway/README.md`](edge-gateway/README.md).

Measured with the broker **stopped for 60 seconds** while the plant kept running: 420 messages
waited on disk, all were delivered after the broker returned, and the 564 messages the gateway
enqueued during the test equal the 564 rows the reporting service inserted (nothing lost,
nothing doubled). A 30-second outage drained 528 ms after the broker started.

The gateway does not poll the 24 SMT machines: they speak IPC-CFX (IPC-2591), see below.

## SMT machines on IPC-CFX

SMT equipment usually speaks IPC-CFX: the machine itself publishes events (station state
changes in SEMI E10 terms, completed work with a pass or fail per unit, recipe activations)
over AMQP 1.0. NATS does not speak AMQP, so the machines publish to a RabbitMQ 4 exchange
`cfx`, and [`cfx-adapter/`](cfx-adapter/README.md) (Rust) maps their messages to the contract
and publishes them to JetStream. From there on they are ordinary contract messages: same
ingest, reports, live board and dead-letter stream.

RabbitMQ is only the landing point for CFX, not a second backbone. The adapter accepts a
delivery only after JetStream has confirmed what it made from it, so the queue doubles as the
store-and-forward, and a redelivery maps to the same contract message (sequence number = CFX
timestamp), which the database ignores.

| Measured (everything running) | CFX machines | Machines polled by the gateway |
|---|---:|---:|
| Lamp change to floor plan, p50 / p95, three runs of 100 | 42–47 / 63–126 ms | 77–87 / 110–148 ms |
| Replay of 200,000 queued messages, end to end | 15,000–15,100/s (RabbitMQ classic queue) | 23,000–25,800/s (outbox) |

The CFX path is faster live because nothing polls. Its replay is limited by RabbitMQ (2.4–2.5
cores); a quorum queue managed 9,000–9,800/s and, on one node, adds no replicas, so the lab
uses a durable classic queue. With NATS stopped for 20 s, CFX messages waited in RabbitMQ and
were all written 3 s after NATS returned.

## When the power goes off

A machine that loses power stops mid-state. Its lamp goes dark, but its edge cannot publish
that, so the lamp data simply stops and the last colour (often green) appears to go on.
Guessing from the lamp data ("many machines went dark at once, so it must be the grid") is
the kind of fallback that is wrong exactly when it matters: a shift change, a planned
shutdown, a network fault at the edge all look the same.

So power is judged by the **energy monitoring system (EMS)**, which measures every feeder
(the utility incomer and one main panel per area) on its own UPS and publishes
`oee/v1/{site}/energy/ems/{feeder}/power`: energized or not, and if not, why (utility supply
lost, breaker trip, isolated on purpose, unknown), on every change and at least every
5 minutes. The rule, applied by the reports, the live floor and the timeline alike:

| The EMS says, for the machine's feeder or anything upstream | The time counts as |
|---|---|
| No power (the highest dead feeder gives the cause) | The power-loss state for that cause, whatever the lamp last said |
| Energized | What the lamp says |
| Nothing for more than 15 minutes (`plant.ems_stale_after`) | What the lamp says, marked *no EMS data*: unverified, and shown as such |

What each cause means (utility outage, power trip, isolated for maintenance, no power) and
how it counts in OEE are versioned definitions like the lamp colours. By default a utility
outage is an unplanned stop: production was lost. A plant that reports "OEE under our
control" adds one row making it a planned stop. The rollup stores time per lamp colour
**and** supply status, so all of this is applied when reading, and an EMS report that
arrives late corrects history like any late event.

On the floor a dead feeder raises a banner naming it and the cause; its machines go dark
and drop out of the breakdown list (their red lamps are stale, not breakdowns). The Losses
page shows how much machine time the EMS vouched for, and the timeline hatches power loss and
fades time without EMS data. After power returns, machines come back with their alarm lamp
on; that restart time counts by the lamp (a breakdown), which is a deliberate simplification.

![A breaker trip on the assembly panel](docs/screenshots/floor-power-trip.png)

Tests in `reporting-service/test/power.test.ts`: an outage overriding a stale green lamp, a
trip affecting only its panel, the EMS going quiet (lamp OFF stays "switched off", not an
outage), raw and rollup agreeing, and older definition versions still giving lamp-only numbers.

## The same state on both sides

The machine team's edge panel (left) and the dashboard (right). ASM-004 was set to red
on the panel (its PLC register changed, the Rust gateway picked it up); on the dashboard it
turned red at the same moment and the walk to it from maintenance is drawn. The panel's form
is where an operator gives the stop reason.

![Edge panel and dashboard side by side](docs/screenshots/side-by-side.png)

**Measured latency** (`tools/e2e-latency.mjs`, headless Chromium, all on one laptop so the clocks agree,
200 machines live at the same time):

| From | To | p50 | p95 | p99 | Samples |
|---|---|---:|---:|---:|---:|
| Lamp set on the machine (PLC), through the Rust gateway | Machine repainted on the dashboard's floor plan (MutationObserver, next frame) | 59 ms | 88–99 ms | 103–108 ms | 2 × 100 |
| Machine timestamp, every live lamp change, through the gateway | Event received in the browser | 44 ms | 77 ms | 86–94 ms | 205, 171 |
| The same two, the floor waiting for the database commit (before the live path), same day | | 80 ms, 61 ms | 123 ms, 101 ms | 210 ms, 156 ms | 100, 211 |
| The same two, before the live path, first measured | | 82 ms, 68 ms | 121 ms, 102 ms | 162 ms, 152 ms | 100, 195 |
| Lamp set, machines publishing MQTT directly (`MACHINE_MODE=direct`) | Machine repainted on the floor plan | 31 ms | 47 ms | 62 ms | 100 |

**Show and archive at the same time.** The floor screen used to wait for the database: the ingest
committed a batch, told the reporting service, and only then did the change go out. Now the
reporting service reads the plant's streams on the hub itself, beside the ingest, the way a SCADA
event manager sends each change to the screens and to the archive in parallel. That took about
20 ms off the median and half the p99. The trade-off: during an archive backlog the screen is
ahead of history, so a report can briefly not yet have a state the floor shows. `/api/<site>/health`
says by how much (`archive.behind_s`: the newest event shown against the newest committed).

With PostgreSQL paused for 61 s (`docker pause`) during a run of 150 forced changes, the floor
kept going: 149 were painted, at 64 / 94 / 107 ms (p50 / p95 / p99; one timed out after 5 s). The
archive fell behind in step, to 60.2 s, and was level again within half a second of the database
coming back. Before the live path the floor would have stood still for as long as the database did,
since it waited for the commit (by construction; not measured).

With the gateway, most of the path is polling: a 50 ms poll interval and 31–36 ms to read all
200 PLCs over 8 connections. (With the ingest in the reporting service, the first row was
90 / 144 / 371 ms; the direct-MQTT row was measured then.) Without it, it was the 5 ms batching window in the ingest consumer
and the database commit; the live path skips both.
During a 100,000-message burst the live path reads the burst too, in stream order, but no longer
waits for it to be written (not measured yet).

**Ingest throughput** (`machine-app/tools/burst.ts 100000`, 24 MQTT connections, QoS 1, while the
simulator kept running): the broker accepted and acknowledged 100,000 messages in 3.5 s
(28,400/s); all of them were validated, written and acked after 6.3 s, **15,800 messages/s end
to end**, three runs within 1 %. The TypeScript ingest measured 16,550/s here, so this test is
not limited by the ingest: watching the consumer during a burst, the broker stops delivering
for 1 to 2 s while it is storing MQTT messages, and the ingest's connections sit idle. With
the stream in four partitions (below), three runs: 15,800–19,000 messages/s end to end, with
everything written 0.1–0.2 s after the last PUBACK. The ingest no longer waits; the limit is
the broker's MQTT intake itself. The backlog drain below measures the ingest on its own. Two
things learned on the way:

- The first batcher managed 2,000/s because it queued many small batches; letting the next
  batch fill while one is being written fixed that.
- The burst tool first sent backdated lamp events. A late lamp event changes history until
  that machine's next event, which here was 17 months later, so every burst forced a
  17-month recompute and throughput fell to 2,700/s. The refresher now recomputes only up to
  each machine's next event and shares one pass between machines with the same window, and
  the burst sends zero-part counts timestamped now, which measures ingest rather than a
  late-data pathology.

**Outbox replay** (`tools/outbox-replay.sh 200000`): the gateway restarts with 200,000
messages waiting in its SQLite outbox (a long outage), publishes them to JetStream with up to
4,096 unconfirmed, and the ingest writes them while the plant keeps running. These runs were
with one plant on one NATS server until the many-plants rows: there, the plant's NATS stores
first and the hub sources it (see [Many plants](#many-plants-one-central-system)).

| Stream | Outbox empty after | Messages/s, end to end | Gateway | NATS server |
|---|---:|---:|---:|---:|
| One stream, 5 runs | 11.6–14.5 s | 13,700–17,200 | 0.7–0.9 cores | 1.3–1.6 cores |
| Four partitions, 3 runs | 7.7–8.6 s | **23,000–25,800** | 0.9–1.1 cores | 2.4–2.7 cores |
| Many plants, one stream at the plant and one centrally, 3 runs | 9.0–9.3 s | 11,900–12,300 | 0.85–0.89 cores | leaf 1.1, hub 1.7 cores |
| Many plants, four partitions at the plant and four centrally (now), 3 runs | 8.0–10.2 s | **19,400–24,000** | 0.7–0.9 cores | leaf 1.0–1.3, hub 2.2–2.7 cores |

The ingest was caught up 0.02–0.2 s after the outbox was empty in every run. How the split
came about:

- Each part alone was much faster than the 13,700–17,200/s together: JetStream stored
  57,000 messages/s with nothing reading the stream, and the ingest drained 53,000–66,000/s
  with nothing being stored. With the worker reading as messages arrived, a 200,000-message
  publish took 14.0 s instead of 3.5 s, and NATS sat at one core: one stream's storing and
  delivering take turns.
- `nats bench` (in `natsio/nats-box`), a publisher and a consumer per stream: publishers at
  68,000 messages/s on one stream, about 146,000/s together on four. (The later Rust benchmark,
  below, measures end to end: 25,900/s on one stream, 40,900/s on four.)
- So the server maps `oee.v1.{site}.{area}.{line}.{machine}.{kind}` to
  `oee.{0..3}.v1....` by a hash of the machine (or feeder) token
  (now in each plant's [`nats/leaf.conf`](nats/leaf.conf)), and each partition is its own
  stream: `PLANT_0..3` at the plant, `OEE_<SITE>_0..3` centrally. One machine always lands in
  the same partition, so its messages stay in order. Publishers, the gateway and MQTT devices
  alike, do not change. `PLANT` and `OEE_<SITE>` stay for subjects the mapping does not match
  (to be dead-lettered) and the history from before the split. The ingest worker, the
  ClickHouse sink and the TypeScript ingest read all five, with acknowledgements per stream.
  When the lab first became many plants, each plant had one stream at the plant and one
  centrally, and a plant replayed at about what one stream allowed (11,900–12,300/s); with the
  partitions back inside each plant it is 19,400–24,000/s.
- JetStream's batch publishing, one confirmation per batch, was slower: atomic batches of
  1,000 replayed at 9,300/s (the server took 0.8–1.5 s to commit each batch), and the
  fast-ingest mode published 15,600/s from Bun against 17,500/s for one-by-one publishes.
- A longer collecting window in the ingest (20 ms instead of 5) changed nothing.

At this plant's 13 messages/s, ten hours of outage is about 470,000 messages: about 20 s to
replay.

**Draining a backlog** (`tools/drain-bench.sh`): messages queued in JetStream while the ingest
is stopped (what an outage leaves behind), then drained; the full ingest path (contract check,
insert, duplicate check, acknowledgement). CPU from the containers' cgroups over the drain, in
cores. 200,000 messages unless noted.

| Ingest | Writers | Messages/s | PostgreSQL | NATS server | Ingest process |
|---|---:|---:|---:|---:|---:|
| TypeScript (Bun), in the reporting service | 1 | 18,876 | 0.93 | | 0.51 |
| | 2 | 34,116 | 1.86 | | 0.85 |
| | 4 | 30,209 | 1.85 | | 0.83 |
| | 8 | 36,953 | 4.11 | | 1.03 |
| Rust worker, one ack per message | 4 | 42,215 | 2.64 | 2.3 (sampled) | 1.03 |
| | 8 | 37,915 | 3.84 | | 1.07 |
| Rust worker, cumulative acks (default) | 4, 3 runs | 41,000–51,000 | 2.1–3.1 | 1.0–1.2 | 0.7–0.9 |
| | 8, 1 run | 66,020 | 4.63 | 1.50 | 1.41 |
| | 8, 400,000 messages, 4 runs | 53,000–65,000 | 4.1–4.8 | 1.3–1.5 | 1.1–1.4 |
| | 8, 400,000 messages, with the ClickHouse sink running too, 2 runs | 37,000–48,000 | 3.0–3.9 | 2.2 | 1.4–1.6 |
| Rust worker, four stream partitions (default), with the ClickHouse sink | 8, 400,000 messages, 2 runs | 44,900–56,500 | 3.6–3.7 | 1.7–1.9 | 1.4 |
| Rust worker, four partitions, JSON rows, 1,000 per batch (before) | 8, 400,000 messages, 3 runs | 63,500–66,700 | 4.0–4.1 | 1.2–1.3 | 1.2 |
| Rust worker, typed arrays (`unnest`), 10,000 per batch (default) | 8, 400,000 messages, 4 runs | 83,500–95,400 | 4.0–4.5 | | |
| ClickHouse sink alone (no PostgreSQL) | 2.25 million messages, 1 run | 233,500 | ClickHouse 0.55 | 4.3 | 2.3 |

What each step showed:

1. **One writer: PostgreSQL is the limit.** One connection is one backend process, one core;
   writes never run in parallel inside it. Messages go to the writer of their machine (a hash),
   so each machine's events are still written in order; the dirty-hour keys are inserted sorted
   so writers cannot deadlock on them.
2. **Two writers and up, in TypeScript: Bun's one JavaScript thread is the limit** (about 1
   core) while PostgreSQL has cores to spare. A CPU profile: the NATS client (parsing deliveries,
   one acknowledgement per message) takes the largest share, validation about an eighth, the
   database driver about a twentieth.
3. **The same work in Rust** (tokio, async-nats, tokio-postgres; same SQL, same checks; the
   contract check costs 1.9 µs per message) spreads over cores, but per message it was not much
   cheaper, and now the **NATS server** used 2.3 cores: one acknowledgement per message is work
   for the server too.
4. **Cumulative acknowledgements**: one "ack all up to here" per batch. The server's CPU fell by
   more than half and the drain reached 53,000–66,000/s with 8 writers, with **PostgreSQL the
   limit again** at 4–5 cores of this 6-core laptop. "Ack all" covers every message the server
   delivered up to that point, including messages delivered to a process that died, so the ack
   only moves over a run of sequences the process finished itself; a gap waits for the server to
   redeliver (`ingest-worker/src/acks.rs`). Tested by killing the worker with SIGKILL in the
   middle of a 300,000-message drain: after the restart all 300,000 were in PostgreSQL and in
   ClickHouse. The first version did not have the gap rule, and a plain restart lost one lamp
   event in ClickHouse; the comparison against PostgreSQL below found it.

5. **Cheaper writes.** The batch used to travel as one JSON document per kind, parsed by
   PostgreSQL (`jsonb_to_recordset`). On this laptop the drain takes all six cores (PostgreSQL,
   NATS, the worker and what else runs here), so the measure that carries over to a server is
   PostgreSQL's CPU time per message: database cores divided by messages per second. Same
   statement, same duplicate check and rollup marking, 400,000 messages, 8 writers:

   | Rows sent as | Batch | Messages/s | PostgreSQL CPU per message |
   |---|---:|---:|---:|
   | JSON (before) | 1,000 | 66,200–66,800 | 67–68 µs |
   | JSON | 10,000 | 75,700–81,600 | 56–58 µs |
   | typed arrays (`unnest`) | 5,000 | 73,100–79,000 | 50–52 µs |
   | typed arrays (`unnest`, default) | 10,000 | 83,500–95,400 | 47–51 µs |
   | binary `COPY` into temporary tables, then the same insert | 10,000 | 76,000–92,000 | 47–65 µs |

   Bigger batches did most of it (each commit has a fixed cost); typed arrays in the binary
   protocol took off about another 10 %. `COPY` was no better and less steady, so it was
   dropped. A batch only fills up when there is a backlog; live messages still go after the
   5 ms linger. SIGKILL in the middle of a 300,000-message drain (at 139,169 rows): after the
   restart, all 300,000 in PostgreSQL, each once. `PG_WRITE=json` and `BATCH` bring the old
   behaviour back for comparison.
6. **ClickHouse alone** (`INGEST=service` with `CLICKHOUSE_URL`, reporting service stopped, so
   nothing writes PostgreSQL) drained 2.25 million queued messages at 233,500/s, with
   ClickHouse at 0.55 cores; NATS (4.3 cores) and the worker (2.3) were the limit. Two shorter
   runs, about 1.5 s each, measured 165,000 and 187,000/s. These are inserts only: ClickHouse
   removes duplicates later, when it merges, so that work is not in the number.

For one plant this is far more than needed (live traffic is about 13 messages/s). It matters
for a central service taking many plants, or for catching up after a long outage: 10 hours
of 200 machines is about half a million messages, under 10 s to drain.

## Reports

![OEE per shift](docs/screenshots/oee-shift.png)

![Line timeline: lamp states, power loss hatched](docs/screenshots/timeline.png)

## Hand-checked example

`machine-app/tools/handcheck.ts` publishes one morning shift for IM-001 over MQTT and
reads it back from the API; `reporting-service/test/oee.test.ts` does the same in SQL with a
30 s cycle.

| Time | 06:00 | 07:30 | 08:00 | 10:00 | 10:15 | 12:00 | 13:00 | 14:00 |
|---|---|---|---|---|---|---|---|---|
| Lamp | green | red | green | yellow | green | white | green | off |

- Run: 90 + 120 + 105 + 60 = 375 min = 22,500 s. Stops: red 30, yellow 15, white 60 min.
- Parts: 910 at an ideal cycle of 23 s, 889 good, 21 rejected.
- White as idle (a loss): planned 480 min. A = 22,500 / 28,800 = 78.13 %, P = 910 × 23 / 22,500 =
  93.02 %, Q = 889 / 910 = 97.69 %, **OEE = 70.997 %** (check: 889 × 23 / 28,800).
- White as no order (planned stop): planned 420 min, A = 89.29 %, **OEE = 81.14 %**.

Result of `bun tools/handcheck.ts` against the running stack (definitions version 14, the initial set):

```
ok   availability expected 0.781250  got 0.781250
ok   performance  expected 0.930222  got 0.930222
ok   quality      expected 0.976923  got 0.976923
ok   oee          expected 0.709965  got 0.709965
```

## Benchmark

`reporting-service/bench/bench.ts` on six months of history for 200 machines, while the
simulator was running live.

- Machine: AMD Ryzen 5 PRO 4650U with Radeon Graphics, 12 threads, 31 GB RAM; database in Docker on the same laptop
- PostgreSQL 17.12, TimescaleDB 2.32.2
- Data: 200 machines, 2026-06-10 to 2026-12-10 (182 days)
- Raw: 1,677,644 lamp events (38 MB compressed), 5,571,830 part counts (107 MB); rollup: 1,779,230 lamp-hours (301 MB)
- Median of 7 runs after one warm-up (3 runs for the whole-history raw queries), timed from the client

| Query | Rows | From rollups | From raw events | Speed-up | Max OEE difference |
|---|---:|---:|---:|---:|---:|
| Plant, by hour, last 24 h | 24 | 13.5 ms | 281 ms | 21× | 3.3e-16 |
| Plant, by shift, last 7 days | 22 | 33.9 ms | 867 ms | 26× | 1.1e-15 |
| Plant, by day, last 30 days | 31 | 140.5 ms | 2627 ms | 19× | 1.4e-15 |
| Plant, by week, all 182 days | 27 | 711.1 ms | 21502 ms | 30× | 3.5e-15 |
| One machine, by shift, last 7 days | 22 | 15.3 ms | 105 ms | 7× | 1.1e-16 |
| One machine, by week, all 182 days | 27 | 47.0 ms | 1842 ms | 39× | 5.6e-16 |
| Every machine, by day, last 30 days (6,000 rows) | 6200 | 1229.0 ms |  |  |  |
| Every machine, whole range, all 182 days | 200 | 7109.6 ms | 23311 ms | 3× | 5.4e-15 |
| Plant, by day, last 30 days, definitions as of version 7 | 31 | 142.5 ms |  |  |  |
| Downtime Pareto, last 7 days | 8 | 46.3 ms |  |  |  |
| Timeline, one line (10 machines), 24 h, from raw events | 391 | 58.8 ms |  |  |  |

"From raw events" runs the same report through `oee_report_raw()`, which builds state
intervals from `lamp_event` with `lead()`, cuts them by the EMS supply intervals and matches
stop reasons, for the whole range at query time. Both give the
same OEE (the last column is the largest difference in any bucket).

What made the difference, measured along the way:

- **Plan caching.** postgres.js uses prepared statements; after five runs PostgreSQL switched
  to a generic plan and the 30-day report went from 0.2 s to 13.7 s. The service connects
  with `plan_cache_mode = force_custom_plan`.
- **Real-time aggregation off.** With constant time parameters the continuous aggregate's
  real-time union chose a sequential scan that called `cagg_watermark()` per row: 2.3 s
  instead of 170 ms. The aggregate is materialized-only and the service refreshes the open hour.
- **Aggregate before joining.** Collapsing `lamp_hourly` to (hour, colour) before applying
  definitions and the calendar halved the plant queries (200 ms to 100 ms for 30 days).
- **No foreign keys on raw hypertables.** FK checks cost 3.3× insert throughput here
  (7.2 s vs 2.2 s for 120k rows); the ingest resolves every reference before writing instead.
- **Compression.** Raw lamp events compress to 37 MB, part counts to 106 MB, the hourly
  rollup from 211 MB to 35 MB. It did not change query times here.
- **Reasons matched in one sorted pass.** Attaching about a million stop reasons to their stops
  with one indexed lookup each made the six-month rollup rebuild take 197 s; putting lamp
  changes and reasons into one time-ordered stream with a running max brought it back to
  about 2 s per month.
- **Late data into compressed chunks.** Rebuilding compressed rollup chunks hit TimescaleDB's
  default limit of 100,000 decompressed rows per transaction; the limit is lifted for this
  database, since the refresher already bounds what it rewrites.
- **EMS heartbeats merged early.** Feeder reports every 5 minutes are merged into runs of the
  same state before they are combined with lamp intervals, so a day of heartbeats is usually
  one interval per feeder.

The slow path is per-machine reporting over long ranges (7.1 s for 200 machines × 182
days). One way past it, measured below, is ClickHouse beside PostgreSQL; the other would be a
daily rollup per colour (a hierarchical continuous aggregate) for days without a definition
boundary.

### ClickHouse beside PostgreSQL

`docker compose --profile analytics` adds ClickHouse 26.11. The ingest worker feeds it the raw
events from the stream through its own durable consumer; master data and the definitions stay
in PostgreSQL and ClickHouse reads them live (PostgreSQL table engine, a few hundred rows), so a
new definition counts at once and nothing is copied twice. `clickhouse/oee_report.sql` is the
whole report from raw events at query time, with no rollup: EMS reports to supply intervals,
the highest dead feeder per machine (an `ASOF JOIN`), lamp and supply changes merged into one
time-ordered stream per machine, split by hour, classified by the definitions as of any
version, bucketed by the plant calendar.

`reporting-service/bench/clickhouse.ts`, the same reports three ways, on the same data and at
the same time. Both hold the same rows: 1.7 million lamp events, 14.7 million part counts (9.1
million of them zero-part test messages from the last day) and 0.3 million EMS reports.

| Query | Rows | PostgreSQL, rollups | PostgreSQL, raw | ClickHouse, raw | Max difference (A, P, Q, OEE) |
|---|---:|---:|---:|---:|---:|
| Plant, by hour, last 24 h | 24 | 23.4 ms | 17.0 s | 486 ms | 2.6e-15 |
| Plant, by shift, last 7 days | 22 | 55.2 ms | 24.5 s | 343 ms | 3.0e-15 |
| Plant, by day, last 30 days | 31 | 121 ms | 19.4 s | 433 ms | 4.8e-15 |
| Plant, by week, all 182 days | 27 | 2.2 s | 29.0 s | 848 ms | 9.2e-15 |
| One machine, by shift, last 7 days | 22 | 9.8 ms | 122 ms | 197 ms | 3.3e-16 |
| One machine, by week, all 182 days | 27 | 43.0 ms | 2.1 s | 395 ms | 6.7e-16 |
| Every machine, by day, last 30 days | 6200 | 1.3 s |  | 493 ms | 7.8e-16 |
| Every machine, whole range, all 182 days | 200 | 8.1 s | 29.4 s | 793 ms | 8.5e-15 |
| Plant, by day, last 30 days, definitions as of version 7 | 31 | 125 ms |  | 426 ms | 5.6e-16 |

- **Same numbers.** Availability, performance, quality and OEE agree to 10⁻¹⁴ in every bucket,
  and the hand-checked shift comes back as 0.709965 from ClickHouse too. Comparing OEE alone is
  not enough: a lamp event missing from ClickHouse moved 15 s from "unplanned" to "running" in
  one hour, and OEE did not change (run time cancels out of availability × performance); only
  the definitions-as-of-version-7 report, which has no unplanned class, showed it.
- **Long ranges and every machine: ClickHouse from raw events beats PostgreSQL from rollups**,
  10× for 200 machines over 182 days (0.8 s vs 8.1 s).
- **Short ranges: the rollups win.** ClickHouse has a floor of about 200 ms: about 60 ms to work
  out the supply status of every feeder for the range, the window passes, and reading the
  definitions from PostgreSQL. A 7-day report for one machine is 10 ms from the rollups.
- So the API picks: `/api/report` goes to ClickHouse for every machine over more than 7 days
  and anything over 60 days, otherwise to the rollups; `source=postgres|clickhouse` forces one,
  and the dashboard shows which answered. If ClickHouse fails, the rollups answer.
- The PostgreSQL columns here are slower than in the table above. The raw path now also reads
  the 9.1 million zero-part counts the drain and burst tests added to the last day. The
  plant-by-week rollup report also went from 0.7 s to 2.2 s, which I have not looked into.

Bulk history: 8.12 million messages (machines, EMS and stop reasons) generated, validated and
imported in 269 s (30,000/s); without reasons, 7.55 million in 236 s through a staging table and `INSERT ... ON CONFLICT DO NOTHING`, so a
re-import is harmless; rollups for the six months took another 34 s. Runs on this laptop
ranged from 210 s to 367 s depending on what else it was doing. One run took 417 s because the
compression policy compressed chunks mid-import; the importer now pauses it.

### NATS JetStream or RabbitMQ Streams

The SMT machines brought RabbitMQ into the lab, so: could RabbitMQ (Streams for the log, its MQTT
plugin for devices, native AMQP 1.0 for CFX) be the only broker? `tools/broker-compare.sh` runs
the same workload on both, on this laptop, next to the running lab, with the same client
language: [`tools/broker-bench`](tools/broker-bench/src/main.rs) (Rust: async-nats and
rabbitmq-stream-client). K streams, one publisher per stream waiting for confirms (up to 4,096
unconfirmed, like the gateway), one consumer per stream acknowledging every 1,000 messages
(JetStream `AckPolicy::All` like the ingest worker; a stored offset in RabbitMQ). 1,000,000
messages of 200 bytes, timed until the last one is consumed and acknowledged. Four runs (broker
CPU from two of them; MQTT intake three runs):

| | NATS JetStream 2.15 | RabbitMQ 4.2 Streams |
|---|---:|---:|
| 1 stream: publishes confirmed per second | 25,600–25,900 | 310,000–379,000 |
| 1 stream: end to end per second | 25,600–25,900 | 33,100–34,400 |
| 4 streams: publishes confirmed per second | 39,100–40,900 | 370,000–411,000 |
| 4 streams: end to end per second | 39,100–40,900 | 106,000–108,000 |
| Broker CPU, 1 / 4 streams | 1.5 / 3.2 cores | 0.1 / 0.4 cores |
| MQTT intake, 24 connections, QoS 1, nothing consuming (`machine-app/tools/mqtt-intake.ts`) | 44,700–50,800 | 63,500–64,800 |

- The difference is the protocol. The RabbitMQ stream client batches publishes and the server
  confirms and delivers in chunks; a JetStream publish is one message and one confirmation. On
  JetStream the publisher is the limit (consumers keep up); on RabbitMQ the publisher finishes in
  under 4 s and the consumers (the Rust client delivers one message at a time) are the limit.
- Same durability class: neither syncs to disk before confirming. RabbitMQ streams rely on the
  page cache and replication ([docs](https://www.rabbitmq.com/docs/streams)); JetStream here
  syncs every 2 minutes (`sync_interval`, the default).
- Not measured: the whole lab on RabbitMQ. PostgreSQL drains 83,500–95,400 messages/s (typed
  arrays, 10,000 per batch), so on a real server either broker feeds the ingest faster than the database writes. What would
  change is operations (one broker instead of two; RabbitMQ's upgrade rules and Erlang against
  a single NATS binary, 273 MB against 44 MB of image, 177 MB against 129 MB of memory here)
  and what would have to be rebuilt: RabbitMQ streams keep no last message per subject, so the
  live board would read the last states from PostgreSQL at start.

## Choices made here

- **Hono 5.0.0** (released 2026-12-08), **Bun 1.4**, **TimescaleDB 2.32 on PostgreSQL 17**, **NATS 2.15**,
  **SolidJS 1.9** (Solid Query 5 does not support Solid 2 yet), **Kobalte** for accessible select and popover.
- One PostgreSQL server with the TimescaleDB extension and a database per plant: raw
  hypertables, rollups and the plain reporting tables of a plant live side by side.
- Plant time is the plant's own: Singapore (UTC+8) with the production day from 06:00 for
  `sg01`, Monterrey (UTC−6) from 07:00 for `mx01`; three 8-hour shifts.
- Five lamp colours plus "off". Initial meaning: white = idle (a loss); the definitions screen
  is where "white means no order, outside planned time" gets added.
- The simulator runs 20× faster than a real plant (`LIVELY=20`) so the board moves during a demo;
  history is generated at normal speed. About 1 % of live messages are sent twice on purpose.
- Server-sent events rather than WebSockets: the browser only listens, SSE reconnects by itself
  and passes through proxies as plain HTTP.
- Live fan-out runs beside the archive, not after it: the floor shows a change when it reaches the
  hub, and the database commit follows. During an archive backlog the floor is ahead of the
  reports, and `/api/<site>/health` shows by how much. Shift counts still wait for the commit
  (they are sums, and duplicates are only known there).
- Power distribution: one utility incomer feeding one main panel per area; the EMS reports
  every feeder at least every 5 minutes and a report is trusted for 15 minutes.
- Machines are PLCs read by the Rust gateway (`MACHINE_MODE=gateway`, the default); setting
  `MACHINE_MODE=direct` makes the simulator publish MQTT itself, for comparison.
- Stop reasons: ISO 22400-2 time elements and ISO 14224 failure coding; only codes confirmed
  from public sources are in the catalogue.
- The ingest is Rust (`ingest-worker/`); the reporting service can still ingest itself
  (`INGEST=service`), which is how the two were compared.
- ClickHouse is optional (`--profile analytics`) and holds raw events only; PostgreSQL stays
  the system of record and the source of master data and definitions.
- The SMT machines speak IPC-CFX through RabbitMQ (AMQP 1.0 is what CFX uses); NATS JetStream
  stays the backbone, because the rest is built on its replay from any point, the last state
  per subject for the live board, cumulative acknowledgements and the MQTT listener for
  devices. A CFX recipe name is taken as the product code here.
- No authentication, no TLS: a lab on localhost. See below.

## What I would do in production

- **Edge.** Real PLC or IO-Link signals into an edge gateway on a UPS (like the EMS) that buffers to disk while the
  network is down and publishes to JetStream with TLS and its own NATS credentials. MQTT stays
  open for devices that only speak MQTT (HMIs, meters, third-party sensors).
  NATS leaf nodes per site, with mutual TLS on the link and logins (done here).
- **Auth.** An account per plant and per-gateway publish permissions (`oee.v1.sg01.moulding.>`),
  OIDC for the dashboard and API, roles for who may change definitions.
- **Validation and governance.** The contract versioned in its own repository with a CI check
  on both sides; a schema registry if more teams join. DLQ alerting and a replay tool.
- **Audit trail for a regulated plant.** Definitions are already append-only with who,
  when and why. Add electronic signatures for definition changes (approve before
  `valid_from` takes effect), database roles so the app can only insert raw events,
  published shift reports stored with the definition version they used, and the audit
  tables in a separate schema with restricted access (in the spirit of 21 CFR Part 11 and
  ISO 13485 record controls).
- **Operations.** Retention and tiered storage for raw data, the rollup refresh as a
  database job with monitoring, backups and restore tests, a read replica for BI tools.
- **Language.** Rust where the work is per message and never stops: the edge gateway (small,
  long-running, predictable memory, disk buffering) and the ingest (it moved the limit from
  Bun's one thread back to the database). The API, live board and rollups stay TypeScript.
  Next for the gateway: OPC UA as well as Modbus, TLS and a client certificate, and an outbox
  size limit with an alarm.
- **Data.** Equipment-class-specific ISO 14224 failure modes and the remaining mechanism codes
  (from the standard itself, not public summaries), planned
  production schedules from the ERP instead of inferring "no order" from a white lamp, and
  ideal cycle times versioned the same way as the other definitions.

## License

MIT
