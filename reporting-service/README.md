# Reporting service (platform team)

Hono v5 on Bun. Consumes machine messages from NATS JetStream, owns the database
(TimescaleDB on PostgreSQL 17) and serves the OEE API and the live stream.

```
src/
  bus.ts        NATS connection; creates the JetStream streams it owns
  ingest.ts     durable consumer: validate, write, ack, fan out; bad messages to the DLQ
  contract.ts   JSON Schema validation against ../contract (Ajv), subject parsing
  writer.ts     one-round-trip idempotent insert of a batch
  live.ts       committed lamp states: OEE_LIVE stream -> in-memory map -> SSE clients
  rollup.ts     keeps the hourly rollups current
  api.ts        HTTP API
  layout.ts     floor layout validation and the generated first layout
  import.ts     bulk history import (NDJSON from the machine team)
  migrate.ts    SQL migrations, master data from the asset register
db/migrations/  schema, functions (the OEE formula lives here, once), reference data
test/           formula, hand-checked shift, definition versioning, idempotency, power (EMS), layouts, stop reasons
bench/          report query benchmark
```

## Streams

| Stream | Subjects | Kept | Purpose |
|---|---|---|---|
| `OEE_INGEST` | `oee.v1.>` | 7 days | Everything the machines publish over MQTT |
| `OEE_DLQ` | `oee.dlq.>` | 30 days | Rejected messages, reason in headers |
| `OEE_LIVE` | `oee.live.v1.>` | last message per subject | Committed lamp states per machine and EMS reports per feeder, for live views |

The ingest consumer (`reporting-ingest`) is durable with explicit acks. Messages are
batched (up to 1,000, or 5 ms), written in one transaction, and acked only after the
commit. If the database fails the batch is nak'd and redelivered; the primary key
`(machine_id, ts, seq)` turns redeliveries into no-ops.

## API

| | |
|---|---|
| `GET /api/stream` | Server-sent events: `snapshot`, `state`, `power`, `reason`, `counts` (shift totals, once a second), `rollup`, `definitions`, `layout` |
| `GET /api/live` | Current lamp state of every machine |
| `GET /api/report?grain=hour\|shift\|day\|week\|all&from&to&by=plant\|machine&machine&version` | OEE with its components |
| `GET /api/losses?from&to&machine&version` | Lost time by state, and the machines that lost most |
| `GET /api/timeline?from&to&line&version` | Lamp state intervals, from raw events |
| `GET /api/definitions` | Every definition row ever recorded, and what is valid now |
| `POST /api/definitions/color-map` | `{color_id, state_id, valid_from, reason}` |
| `POST /api/definitions/supply-map` | `{supply_id, state_id, valid_from, reason}`: what an EMS power-loss cause means |
| `POST /api/definitions/state-rule` | `{state_id, time_class, valid_from, reason}` |
| `GET /api/layout`, `POST /api/layout` | Floor plan (latest revision, or one generated from the asset register); save with `{doc, note, base}`, refused if someone saved since `base` |
| `GET /api/countboard` | Current shift: per machine, planned time so far and the ideal cycle of the product it is making (live counts come over the stream) |
| `GET /api/failures?from&to&machine&format=csv` | Failure log in ISO 14224 terms: one row per failure with duration, mode, mechanism, cause, item |
| `GET /api/ingest/stats` | Counters, edge-to-commit latency, consumer lag |
| `GET /api/meta`, `/api/calendar/now`, `/api/health` | Labels, current shift, health |

`version` reproduces a report as it was under an older set of definitions.

## Run and test

```sh
docker compose up -d db nats
bun install
bun src/main.ts            # migrates, then serves :8787
bun test                   # needs the db container; creates throwaway databases
bun bench/bench.ts         # times report queries against the data that is loaded
```

| Variable | Default |
|---|---|
| `DATABASE_URL` | `postgres://oee:oee@localhost:5433/oee` |
| `NATS_URL` | `nats://localhost:4222` |
| `PORT` | `8787` |
