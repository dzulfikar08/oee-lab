# ingest-worker (Rust)

The reporting service's ingest on a multi-threaded runtime: tokio, async-nats, tokio-postgres.
It is the default ingest; the reporting service keeps the API, the live board and the rollups.

```
OEE_INGEST_0..3 ──durable "ingest-worker"──> contract check ──> writer lane (by machine) ──> TimescaleDB
                                             │ invalid                    │ after commit
                                             └──> oee.dlq.<reason>        ├──> cumulative ack
                                                                          └──> oee.internal.committed ──> reporting service
OEE_INGEST_0..3 ──durable "clickhouse-sink"──> contract check ──> ClickHouse (optional, CLICKHOUSE_URL)
```

- **Same rules as the TypeScript ingest** (`reporting-service/src/ingest.ts`): the JSON Schemas
  from `contract/schemas` with formats checked, topic and payload naming the same machine, no
  timestamps more than 5 minutes ahead, codes resolved to IDs (an unknown one reloads the
  master data once, then dead-letters). The same SQL: one statement per batch inserts with
  `on conflict do nothing` and marks the touched hours dirty, sorted so lanes cannot deadlock.
- **Writer lanes.** `WRITERS` (default 8) connections; a message goes to the lane of its
  machine (or feeder), so one machine's events are written in order. A failed batch is retried
  in place until it commits.
- **Stream partitions.** The server maps each machine's (or feeder's) subjects to one of
  `PARTITIONS` (default 4) streams, `OEE_INGEST_0..3` ([`../nats/nats.conf`](../nats/nats.conf)),
  so it stores and delivers them in parallel. The worker reads all of them plus `OEE_INGEST`
  (subjects the mapping does not match, and history from before the split) into the same
  writer lanes, and tracks acknowledgements per stream. Replaying the gateway's outbox went
  from 13,700–16,800 to 23,000–25,800 messages/s.
- **Cumulative acknowledgements** (`src/acks.rs`). One "ack all up to here" per batch instead
  of one ack per message. "Ack all" covers every message the server has delivered up to that
  sequence, including messages delivered to a process that has since died, so the ack only
  moves over a run of sequences this process finished itself. A gap (a message held by an
  earlier process) holds it until the server redelivers that message after `ack_wait` (10 s);
  below the stream's first sequence a gap is a message gone through retention and is skipped.
- **Committed notices.** After each commit the new rows go to `oee.internal.committed`; the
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
| `DATABASE_URL` | `postgres://oee:oee@localhost:5433/oee` | |
| `NATS_URL` | `nats://localhost:4222` | |
| `WRITERS` | `8` | writer lanes (database connections) |
| `PARTITIONS` | `4` | ingest stream partitions; must match `nats/nats.conf` |
| `INGEST` | `external` | `service`: leave ingest to the reporting service |
| `CLICKHOUSE_URL` | unset | e.g. `http://clickhouse:8123`; `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_DB` |
| `CONTRACT_DIR` | `../contract` | |

```sh
cargo test                                  # acknowledgement rules
cargo run --release --example parse         # contract check cost per message
```

## Measured

Backlog drain (`tools/drain-bench.sh`), 400,000 messages, 8 writers: 53,000–65,000 messages/s
with PostgreSQL at 4–5 cores, against 30,000–37,000 for the TypeScript ingest. Killed with
SIGKILL in the middle of a 300,000-message drain and restarted: all 300,000 in PostgreSQL and
in ClickHouse. Details in the main README.
