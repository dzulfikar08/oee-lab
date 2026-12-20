# Reporting service (platform team)

Hono v5 on Bun. Owns the database (TimescaleDB on PostgreSQL 17) and serves the OEE API and
the live stream. The Rust ingest worker (`../ingest-worker`) writes the machine messages and
tells this service what it committed; with `INGEST=service` this service ingests them itself.

```
src/
  bus.ts        NATS connection; creates the JetStream streams it owns
  ingest.ts     durable consumer (INGEST=service): validate, write, ack, fan out; bad messages to
                the DLQ. followCommitted(): the same fan-out for the Rust worker's batches
  clickhouse.ts long-range reports from ClickHouse, and which source a report goes to
  contract.ts   JSON Schema validation against ../contract (Ajv), subject parsing
  writer.ts     one-round-trip idempotent insert of a batch
  live.ts       committed lamp states: OEE_LIVE stream -> in-memory map -> SSE clients
  rollup.ts     keeps the hourly rollups current
  api.ts        HTTP API
  cache.ts      shared report cache: one query per report for all viewers until the data changes
  layout.ts     floor layout validation and the generated first layout
  import.ts     bulk history import (NDJSON from the machine team)
  migrate.ts    SQL migrations, master data from the asset register
db/migrations/  schema, functions (the OEE formula lives here, once), reference data
test/           formula, hand-checked shift, definition versioning, idempotency, power (EMS), layouts, stop reasons
bench/          report queries (bench.ts), PostgreSQL vs ClickHouse (clickhouse.ts),
                backlog drain (drain.ts, run by ../tools/drain-bench.sh), a synthetic plant's
                load (plant-load.ts), simulated dashboard viewers (viewers.ts, ../tools/viewers-test.sh)
```

## Streams

| Stream            | Subjects                                                                          | Kept                     | Purpose                                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `OEE_<SITE>_0..3` | none: each sources `PLANT_0..3` from the plant's NATS (JetStream domain `<site>`) | 7 days                   | Everything the plant publishes (gateway, CFX adapter, MQTT devices), in four partitions by machine (`PARTITIONS`, must match `nats/leaf.conf`) |
| `OEE_<SITE>`      | none: sources `PLANT`                                                             | 7 days                   | Subjects the partition mapping does not match (dead-lettered), and the history from before the partitions                                      |
| `OEE_DLQ`         | `oee.dlq.>`                                                                       | 30 days                  | Rejected messages of all plants (`oee.dlq.<site>.<reason>`), reason in headers                                                                 |
| `OEE_LIVE_<SITE>` | `oee.live.v1.<site>.>`                                                            | last message per subject | Committed lamp states per machine and EMS reports per feeder, for live views                                                                   |

One service per plant (`SITE`), with its own database (`oee_<site>`, created on first start)
and these streams on the central NATS.

The ingest consumers are durable: `ingest-worker` (the Rust worker, cumulative acks) and
`reporting-ingest` (this service with `INGEST=service`, explicit acks; parallel writer lanes by
machine, `WRITERS`, default 4). Messages are batched (up to 1,000, or 5 ms), written in one
transaction, and acked only after the commit. If the database fails the batch is redelivered;
the primary key `(machine_id, ts, seq)` turns redeliveries into no-ops. `clickhouse-sink` is
the Rust worker's second consumer, for ClickHouse.

## API

|                                                                                                      |                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/stream`                                                                                    | Server-sent events: `snapshot`, `state`, `power`, `reason`, `counts` (shift totals, once a second), `rollup`, `definitions`, `layout`        |
| `GET /api/live`                                                                                      | Current lamp state of every machine                                                                                                          |
| `GET /api/report?grain=hour\|shift\|day\|week\|all&from&to&by=plant\|machine&machine&version&source` | OEE with its components. `source`: `auto` (default: ClickHouse for long ranges when it is configured), `postgres`, `clickhouse`              |
| `GET /api/losses?from&to&machine&version`                                                            | Lost time by state, and the machines that lost most                                                                                          |
| `GET /api/timeline?from&to&line&version`                                                             | Lamp state intervals, from raw events                                                                                                        |
| `GET /api/definitions`                                                                               | Every definition row ever recorded, and what is valid now                                                                                    |
| `POST /api/definitions/color-map`                                                                    | `{color_id, state_id, valid_from, reason}`                                                                                                   |
| `POST /api/definitions/supply-map`                                                                   | `{supply_id, state_id, valid_from, reason}`: what an EMS power-loss cause means                                                              |
| `POST /api/definitions/state-rule`                                                                   | `{state_id, time_class, valid_from, reason}`                                                                                                 |
| `GET /api/layout`, `POST /api/layout`                                                                | Floor plan (latest revision, or one generated from the asset register); save with `{doc, note, base}`, refused if someone saved since `base` |
| `GET /api/countboard`                                                                                | Current shift: per machine, planned time so far and the ideal cycle of the product it is making (live counts come over the stream)           |
| `GET /api/failures?from&to&machine&format=csv`                                                       | Failure log in ISO 14224 terms: one row per failure with duration, mode, mechanism, cause, item                                              |
| `GET /api/ingest/stats`                                                                              | Counters, edge-to-commit latency, consumer lag                                                                                               |
| `GET /api/meta`, `/api/calendar/now`, `/api/health`                                                  | Labels, current shift, health                                                                                                                |

`version` reproduces a report as it was under an older set of definitions.

**Shared report cache** (`src/cache.ts`). `/report`, `/losses`, `/timeline`, `/countboard` and
the OEE part of `/summary` are answered from one cache for all viewers, keyed by path and
parameters (the dashboard asks for whole hours, so viewers of the same page ask for the same
thing). The first request runs the queries and requests arriving meanwhile wait for the same
result; later ones get the stored JSON (`x-cache: hit`). After a rollup refresh the next
request starts one recomputation, and until it lands everyone gets the previous result at once
(`x-cache: stale`), so a report costs one run at a time however many people watch. A new
definition drops everything. `REPORT_CACHE=off` turns it off, to measure without it.

## Run and test

```sh
docker compose up -d db nats
bun install
bun src/main.ts            # migrates, then serves :8787
bun test                   # needs the db container; creates throwaway databases
bun bench/bench.ts         # times report queries against the data that is loaded
```

| Variable                     | Default                                          |
| ---------------------------- | ------------------------------------------------ |
| `SITE`                       | `sg01`                                           |
| `DATABASE_URL`               | `postgres://oee:oee@localhost:5433/oee_<site>`   |
| `NATS_URL`                   | `nats://localhost:4222`                          |
| `NATS_USER`, `NATS_PASSWORD` | unset                                            |
| `NATS_CA`                    | unset                                            |
| `PORT`                       | `8787`                                           |
| `REPORT_CACHE`               | `on` (`off`: every request runs its own queries) |
