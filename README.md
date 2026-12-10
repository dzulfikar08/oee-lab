# OEE lab

A small, working OEE system for a plant with 200 machines: machines publish tower-lamp
changes and part counts over MQTT, a reporting service stores them in TimescaleDB and
computes OEE per hour, shift, day and week, and a dashboard shows the floor live.

It is a lab, built to try out a design, not a product.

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

## Three apps, one contract

To mimic three teams, the system is split into apps that share nothing but a written
contract. Each has its own folder, Dockerfile, compose service and README.

| Folder | Owner | What it is |
|---|---|---|
| [`contract/`](contract/README.md) | both | MQTT topics, NATS subjects, JSON Schemas, the asset register |
| [`machine-app/`](machine-app/README.md) | edge team | Simulates 200 machines; publishes MQTT only; small edge panel on :8081 |
| [`reporting-service/`](reporting-service/README.md) | platform team | Hono v5 on Bun; consumes JetStream; owns TimescaleDB; OEE API and live stream |
| [`dashboard/`](dashboard/README.md) | floor apps team | SolidJS + TanStack Query; floor plan, OEE, losses, definitions, layout designer |

## Run it

Needs Docker (with Compose) and, for the benchmark and tests, [Bun](https://bun.sh).

```sh
cp .env.example .env                 # optional, only to change ports or the machine count
docker compose up -d --build         # TimescaleDB, NATS, reporting, dashboard, machines

# Optional: six months of history (about 7 million messages, 4 to 5 minutes here)
docker compose run --rm -T machines bun src/backfill.ts --months 6 \
  | docker compose run --rm -T reporting bun src/import.ts
```

- Dashboard: http://localhost:8080
- Machine edge panel: http://localhost:8081 (pick a machine, set its lamp, cut the power, silence the EMS, watch the dashboard)
- API: http://localhost:8787/api/ingest/stats
- NATS monitoring: http://localhost:8222

Tests and checks (with the stack running):

```sh
cd reporting-service && bun install && bun test        # formula, versioning, idempotency, layouts, power
cd dashboard && bun install && bun test                # walking routes
cd machine-app && bun install && bun tools/handcheck.ts   # hand-checked shift through MQTT
cd reporting-service && bun bench/bench.ts             # report query benchmark
cd machine-app && bun tools/burst.ts 100000            # ingest throughput
node tools/e2e-latency.mjs                             # machine -> dashboard latency (needs Playwright)
node tools/screenshots.mjs                             # README screenshots (adds one definition)
```

## Event flow

```mermaid
flowchart LR
  subgraph edge["machine-app (edge team)"]
    sim["200 simulated machines<br/>24 line gateways"]
    emsn["EMS meters<br/>6 feeders"]
    panel["edge panel :8081"]
  end
  subgraph broker["NATS 2.15"]
    mqtt["MQTT gateway :1883"]
    ingest[("stream OEE_INGEST<br/>oee.v1.>")]
    dlq[("stream OEE_DLQ<br/>oee.dlq.>")]
    live[("stream OEE_LIVE<br/>last per machine")]
  end
  subgraph rep["reporting-service (platform team)"]
    consumer["durable consumer<br/>validate, batch, write, ack"]
    refresher["rollup refresher"]
    api["Hono API + SSE"]
  end
  db[("TimescaleDB<br/>raw hypertables<br/>hourly rollups<br/>definitions")]
  dash["dashboard :8080<br/>(floor apps team)"]

  sim -- "MQTT QoS 1<br/>oee/v1/site/area/line/machine/state|count" --> mqtt --> ingest --> consumer
  emsn -- "oee/v1/site/energy/ems/feeder/power" --> mqtt
  consumer -- "invalid" --> dlq
  consumer -- "insert ... on conflict do nothing" --> db
  consumer -- "committed lamp and power states" --> live --> api
  refresher --> db
  api -- "SQL functions" --> db
  api -- "server-sent events" --> dash
  sim -.-> panel
```

1. A machine changes colour. Its line gateway publishes `oee/v1/sg01/moulding/im-l1/IM-001/state`
   with QoS 1. NATS turns the topic into the subject `oee.v1.sg01.moulding.im-l1.IM-001.state`
   and the `OEE_INGEST` stream stores it.
2. The reporting service's durable consumer validates it against the contract's JSON Schema,
   resolves codes to IDs, writes the batch in one transaction and only then acks. A crash
   before the ack means redelivery; the primary key `(machine_id, ts, seq)` makes that a
   no-op. Anything invalid goes to `oee.dlq.<reason>` with the error in headers.
3. Committed lamp states are published to `oee.live.v1.<machine>`. The `OEE_LIVE` stream
   keeps the last one per machine, so a restarted service starts with a full picture.
4. The API keeps that picture in memory and pushes each change to every dashboard over SSE.
   The dashboard writes it into the TanStack Query cache; only the changed tile re-renders.
5. Shortly after each write, the hourly rollups are brought up to date and the dashboard is
   told; report queries on screen refetch.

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

  lamp_event { smallint machine_id PK; timestamptz ts PK; bigint seq PK; smallint color_id; smallint product_id }
  part_count { smallint machine_id PK; timestamptz ts PK; bigint seq PK; smallint product_id; int window_s; int good; int reject }
  color_state_map { bigint version PK; smallint color_id; smallint state_id; timestamptz valid_from; text reason }
  state_oee_rule { bigint version PK; smallint state_id; time_class time_class; timestamptz valid_from; text reason }
  lamp_hourly { smallint machine_id PK; timestamptz hour PK; smallint color_id PK; smallint supply_id PK; float seconds; int entries }
  power_event { smallint feeder_id PK; timestamptz ts PK; bigint seq PK; smallint supply_id }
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
Performance   = Σ(parts × ideal cycle time) / run time
Quality       = good / (good + reject)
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
on the panel; on the dashboard it turned red at the same moment and the walk to it from
maintenance is drawn.

![Edge panel and dashboard side by side](docs/screenshots/side-by-side.png)

**Measured latency** (`tools/e2e-latency.mjs`, headless Chromium, all on one laptop so the clocks agree,
200 machines live at the same time):

| From | To | p50 | p95 | p99 | Samples |
|---|---|---:|---:|---:|---:|
| Lamp set on the machine panel | Machine repainted on the dashboard's floor plan (MutationObserver, next frame) | 31 ms | 47 ms | 62 ms | 100 |
| Machine timestamp, every live lamp change | Event received in the browser | 16 ms | 25 ms | 34 ms | 187 |

Most of the path is the 5 ms batching window in the ingest consumer and the database commit.
While a 100,000-message burst is being ingested, live changes wait behind it; a separate
consumer for live state would avoid that (not done here).

**Ingest throughput** (`machine-app/tools/burst.ts 100000`, 24 MQTT connections, QoS 1, while the
simulator kept running): the broker accepted and acknowledged 100,000 messages in 3.5 s
(28,800/s); all of them were validated, written and acked by the reporting service after
6.5 s, **15,300 messages/s end to end**. During the burst the reporting service used 3 to 12 % of
one core and 80 MB of memory; PostgreSQL used one full core. Two things learned on the way:

- The first batcher managed 2,000/s because it queued many small batches; letting the next
  batch fill while one is being written fixed that.
- The burst tool first sent backdated lamp events. A late lamp event changes history until
  that machine's next event, which here was 17 months later, so every burst forced a
  17-month recompute and throughput fell to 2,700/s. The refresher now recomputes only up to
  each machine's next event and shares one pass between machines with the same window, and
  the burst sends zero-part counts timestamped now, which measures ingest rather than a
  late-data pathology.

## Reports

![OEE per shift](docs/screenshots/oee-shift.png)

![Losses: Pareto and line timeline](docs/screenshots/losses.png)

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
- Raw: 1,671,071 lamp events (37 MB compressed), 5,565,197 part counts (106 MB); rollup: 1,640,569 lamp-hours (35 MB)
- Median of 7 runs after one warm-up (3 runs for the whole-history raw queries), timed from the client

| Query | Rows | From rollups | From raw events | Speed-up | Max OEE difference |
|---|---:|---:|---:|---:|---:|
| Plant, by hour, last 24 h | 24 | 20.1 ms | 162 ms | 8× | 4.4e-16 |
| Plant, by shift, last 7 days | 22 | 33.7 ms | 689 ms | 20× | 8.9e-16 |
| Plant, by day, last 30 days | 31 | 140.4 ms | 1856 ms | 13× | 8.9e-16 |
| Plant, by week, all 182 days | 27 | 469.7 ms | 16942 ms | 36× | 3.1e-15 |
| One machine, by shift, last 7 days | 22 | 8.6 ms | 62 ms | 7× | 3.3e-16 |
| One machine, by week, all 182 days | 27 | 35.0 ms | 719 ms | 21× | 5.6e-16 |
| Every machine, by day, last 30 days (6,000 rows) | 6200 | 1079.6 ms |  |  |  |
| Every machine, whole range, all 182 days | 200 | 5700.0 ms | 17428 ms | 3× | 6.0e-15 |
| Plant, by day, last 30 days, definitions as of version 7 | 31 | 128.7 ms |  |  |  |
| Downtime Pareto, last 7 days | 8 | 55.9 ms |  |  |  |
| Timeline, one line (10 machines), 24 h, from raw events | 324 | 28.0 ms |  |  |  |

"From raw events" runs the same report through `oee_report_raw()`, which builds state
intervals from `lamp_event` with `lead()` and cuts them by the EMS supply intervals, for the
whole range at query time. Both give the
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
- **EMS heartbeats merged early.** Feeder reports every 5 minutes are merged into runs of the
  same state before they are combined with lamp intervals, so a day of heartbeats is usually
  one interval per feeder.

The slow path is per-machine reporting over long ranges (5.7 s for 200 machines × 182
days). The next step would be a daily rollup per colour (a hierarchical continuous
aggregate) used for days without a definition boundary.

Bulk history: 7.55 million messages (machines and EMS) generated, validated and imported in
236 s (32,000/s) through a staging table and `INSERT ... ON CONFLICT DO NOTHING`, so a
re-import is harmless; rollups for the six months took another 34 s. Runs on this laptop
ranged from 210 s to 367 s depending on what else it was doing. One run took 417 s because the
compression policy compressed chunks mid-import; the importer now pauses it.

## Choices made here

- **Hono 5.0.0** (released 2026-12-08), **Bun 1.4**, **TimescaleDB 2.32 on PostgreSQL 17**, **NATS 2.15**,
  **SolidJS 1.9** (Solid Query 5 does not support Solid 2 yet), **Kobalte** for accessible select and popover.
- One PostgreSQL instance with the TimescaleDB extension: raw hypertables, rollups and the plain
  reporting tables live side by side.
- Plant time is Singapore (UTC+8), production day starts 06:00, three 8-hour shifts.
- Five lamp colours plus "off". Initial meaning: white = idle (a loss); the definitions screen
  is where "white means no order, outside planned time" gets added.
- The simulator runs 20× faster than a real plant (`LIVELY=20`) so the board moves during a demo;
  history is generated at normal speed. About 1 % of live messages are sent twice on purpose.
- Server-sent events rather than WebSockets: the browser only listens, SSE reconnects by itself
  and passes through proxies as plain HTTP.
- Live fan-out happens after the database commit, so the floor never shows a state the reports
  do not have. It costs a few milliseconds.
- Power distribution: one utility incomer feeding one main panel per area; the EMS reports
  every feeder at least every 5 minutes and a report is trusted for 15 minutes.
- No authentication, no TLS: a lab on localhost. See below.

## What I would do in production

- **Edge.** Real PLC or IO-Link signals into an edge gateway on a UPS (like the EMS) that buffers to disk while the
  network is down and publishes over MQTT with TLS and a client certificate per gateway.
  NATS leaf nodes per site, so a plant keeps working when the link to the centre fails.
- **Auth.** Broker accounts with per-gateway publish permissions (`oee.v1.sg01.moulding.>`),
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
- **Language.** The services stay TypeScript: under load the database is the bottleneck, not
  the service (see the ingest numbers). The edge gateway next to the PLCs is where I would use
  Rust: small, long-running, predictable memory, disk buffering when the network drops.
- **Data.** Reason codes from operators for stops (the lamp says "red", not why), planned
  production schedules from the ERP instead of inferring "no order" from a white lamp, and
  ideal cycle times versioned the same way as the other definitions.

## License

MIT
