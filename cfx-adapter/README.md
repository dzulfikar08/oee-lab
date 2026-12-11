# cfx-adapter (Rust)

The SMT machines speak IPC-CFX (IPC-2591) instead of having a PLC the edge gateway polls. CFX
runs over AMQP 1.0, which NATS does not speak, so the machines publish to RabbitMQ and this
adapter maps their messages to the contract and publishes them to JetStream. Everything after
JetStream (ingest, ClickHouse, the live board, dead-lettering) is the same as for the other
machines.

```
SMT machine ──CFX, AMQP 1.0──▶ RabbitMQ: exchange cfx ──▶ queue oee-cfx ──▶ cfx-adapter ──▶ JetStream (oee.v1....)
  (to: /exchanges/cfx/<handle>.<MessageName>)                                   │ accepted only after JetStream confirms
                                                                                └──▶ NATS KV CFX_RECIPES (active recipe)
```

## Mapping

| CFX message | Contract |
|---|---|
| `CFX.ResourcePerformance.StationStateChanged` | `lamp-state`: `NewState` (SEMI E10) by family: PRD → GREEN, SBY → YELLOW, ENG and SDT → BLUE, USD → RED, NST 6100 (unworked shift) → OFF, other NST → WHITE |
| `CFX.Production.WorkCompleted` | `part-count`: units with `Status` Fail are rejects, the others good; without units, `UnitCount` by `Result`. A one-second window holding the completion |
| `CFX.Production.RecipeActivated` | the machine's product (`RecipeName`), kept in the NATS KV bucket `CFX_RECIPES` so a restart knows it |
| anything else (`WorkStarted`, `FaultOccurred`, ...) | ignored |

Machines are found by their CFX handle (`cfx` in the asset register, e.g. `sg01.smt-l1.SMT-001`).
An unknown handle, a body that is not a CFX envelope, or completed work before any recipe goes
to the dead-letter stream (`oee.dlq.<site>.cfx_*`). Bodies are read as the CFX SDK writes them: UTF-8
JSON in an AMQP Data section, gzip when `content-encoding` says so, one envelope or an array.

Here the recipe name is the product code. In a plant, recipe names would map to products
through a table.

## At-least-once without an outbox

RabbitMQ's queue is the store-and-forward. The adapter takes up to 1,000 deliveries at a time,
publishes what they map to, waits for JetStream to confirm all of it, and only then accepts the
deliveries (in ranges). If NATS or the adapter is down, messages wait in the queue; if the
adapter dies between publishing and accepting, RabbitMQ delivers again. A redelivery maps to the
same contract message, because the sequence number is the CFX timestamp in microseconds, and
the database ignores it on `(machine, ts, seq)`. So there are no count windows to hold open and
no state to lose, except the active recipe, which lives in NATS KV.

## Measured

On the same laptop as the rest of the lab, everything running:

- **Lamp change to floor plan** for the 24 CFX machines (`ONLY=SMT node tools/e2e-latency.mjs`,
  100 changes, three runs): p50 42–47 ms, p95 63–126 ms, against 77–87 / 110–148 ms for
  machines polled by the gateway. No 50 ms polling in the way.
- **Replay** (`tools/cfx-replay.sh 200000`): 200,000 CFX messages queued while the adapter is
  stopped, then drained into PostgreSQL: 15,000–15,100 messages/s end to end with a classic
  queue (two runs), RabbitMQ 2.4–2.5 cores, adapter 0.7, NATS 1.7. All 200,000 rows were in
  the database. A quorum queue managed 9,000–9,800/s; on one node it has no replicas, so the
  lab uses a durable classic queue (with a three-node RabbitMQ, use quorum).
- **NATS stopped for 20 s** with the machines running: the adapter stopped accepting, restarted,
  knew all 24 recipes from the KV bucket, and the queue was empty 3 s after NATS came back.
  Nothing dead-lettered.

At the live rate (24 machines, about one message a second together) a ten-hour outage is
about 36,000 messages: under 3 s to replay.

## Run

```sh
docker compose up -d                       # with the stack: rabbitmq-sg01, cfx-adapter-sg01
cargo test                                 # mapping: states, units, redelivery, gzip/arrays
tools/cfx-replay.sh 200000                 # replay benchmark
open http://localhost:15672                # RabbitMQ (oee / oee)
```

| Variable | Default | |
|---|---|---|
| `AMQP_URL` | `amqp://oee:oee@localhost:5672` | RabbitMQ (AMQP 1.0) |
| `QUEUE` | `oee-cfx` | |
| `NATS_URL` | `nats://localhost:4222` | the plant's NATS (leaf node): streams `PLANT_0..3` (and `PLANT`) and the recipe bucket live there |
| `NATS_USER`, `NATS_PASSWORD` | unset | the login at the plant's NATS (compose: `cfx`) |
| `NATS_CA` | unset | CA file to trust; set, TLS is required |
| `CREDIT` | `5000` | deliveries in flight from RabbitMQ |
| `ASSETS` | `../contract/assets/plant-sg01.json` | asset register (CFX handles) |
