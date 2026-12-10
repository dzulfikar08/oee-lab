# ingest-worker (Rust)

The reporting service's ingest on a multi-threaded runtime: tokio, async-nats, tokio-postgres.
It is the default ingest; the reporting service keeps the API, the live board and the rollups.

```
OEE_<SITE> ──durable "ingest-worker"──> contract check ──> writer lane (by machine) ──> TimescaleDB
                                             │ invalid                    │ after commit
                                             └──> oee.dlq.<site>.<reason>      ├──> cumulative ack
                                                                          └──> oee.internal.<site>.committed ──> reporting service
OEE_<SITE> ──durable "clickhouse-sink"──> contract check ──> ClickHouse (optional, CLICKHOUSE_URL)
```

- **Same rules as the TypeScript ingest** (`reporting-service/src/ingest.ts`): the JSON Schemas
  from `contract/schemas` with formats checked, topic and payload naming the same machine, no
  timestamps more than 5 minutes ahead, codes resolved to IDs (an unknown one reloads the
  master data once, then dead-letters). The same SQL: one statement per batch inserts with
  `on conflict do nothing` and marks the touched hours dirty, sorted so lanes cannot deadlock.
  The rows go as typed arrays (`unnest`, binary protocol), up to `BATCH` (10,000) messages per
  transaction when there is a backlog; `PG_WRITE=json` sends them as JSON like the reporting
  service does.
- **Writer lanes.** `WRITERS` (default 8) connections; a message goes to the lane of its
  machine (or feeder), so one machine's events are written in order. A failed batch is retried
  in place until it commits.
- **One worker per plant** (`SITE`). It reads the plant's central stream `OEE_<SITE>`, which
  the hub sources from the plant's own NATS, and writes the plant's database `oee_<site>`.
  (With one plant, the stream was split in four partitions by machine; replaying the gateway's
  outbox went from 13,700–17,200 to 23,000–25,800 messages/s. Per plant it is now one stream at
  the plant and one centrally: 11,900–12,300/s end to end.) The worker still reads a list of
  streams with acknowledgements per stream, so partitions inside a plant can come back.
- **Cumulative acknowledgements** (`src/acks.rs`). One "ack all up to here" per batch instead
  of one ack per message. "Ack all" covers every message the server has delivered up to that
  sequence, including messages delivered to a process that has since died, so the ack only
  moves over a run of sequences this process finished itself. A gap (a message held by an
  earlier process) holds it until the server redelivers that message after `ack_wait` (10 s);
  below the stream's first sequence a gap is a message gone through retention and is skipped.
- **Committed notices.** After each commit the new rows go to `oee.internal.<site>.committed`; the
  reporting service turns them into live board updates and rollup refreshes exactly as if it
  had written them.
- **ClickHouse sink** (`src/sink.rs`), when `CLICKHOUSE_URL` is set: a second durable consumer
  of the same stream writes the raw events to ClickHouse in batches of up to 50,000, with the
  same acknowledgement rule.

## Run

Part of `docker compose up -d`. With `INGEST=service` the reporting service ingests itself
and this process only runs the ClickHouse sink (or exits). Switching back and forth is safe:
each ingest has its own durable and picks up where it last acknowledged (the first start of
this worker begins where the TypeScript ingest stood); a replay is a no-op in the database.

| Variable | Default | |
|---|---|---|
| `SITE` | `sg01` | the plant: stream `OEE_<SITE>`, subjects `oee.*.<site>....` |
| `DATABASE_URL` | `postgres://oee:oee@localhost:5433/oee_<site>` | the plant's database |
| `NATS_URL` | `nats://localhost:4222` | |
| `WRITERS` | `8` | writer lanes (database connections) |
| `BATCH` | `10000` | messages per transaction, at most (a backlog fills it; live messages go after 5 ms) |
| `PG_WRITE` | `unnest` | `unnest` (typed arrays) or `json` (as before, for comparison) |
| `INGEST` | `external` | `service`: leave ingest to the reporting service |
| `CLICKHOUSE_URL` | unset | e.g. `http://clickhouse:8123`; `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_DB` |
| `CONTRACT_DIR` | `../contract` | |

```sh
cargo test                                  # acknowledgement rules
cargo run --release --example parse         # contract check cost per message
```

## Measured

Backlog drain (`tools/drain-bench.sh`), 400,000 messages, 8 writers: 83,500–95,400 messages/s
with typed arrays and 10,000 per batch, PostgreSQL at 47–51 µs of CPU per message; 63,500–66,700
(67–68 µs) with JSON and 1,000 per batch as before; 30,000–37,000 for the TypeScript ingest. Killed with
SIGKILL in the middle of a 300,000-message drain and restarted: all 300,000 in PostgreSQL and
in ClickHouse. Details in the main README.
