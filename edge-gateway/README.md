# Edge gateway (edge team, Rust)

Sits next to the machines. Polls each machine's PLC over Modbus TCP, turns register changes
into the contract's messages ([`../contract`](../contract)) and publishes them over MQTT to the
plant broker. Between the two is a SQLite outbox: a message is written to disk first and
deleted only when the broker has acknowledged it (PUBACK), so a broker or network outage
loses nothing.

```
PLC registers ──Modbus TCP, every 50 ms──▶ edge.rs ──▶ outbox (SQLite, WAL) ──MQTT QoS 1──▶ broker
                                                 machine state ─┘   ▲ deleted on PUBACK
```

Why Rust here: it runs unattended on a small box next to the line for months, so steady
memory, no garbage-collection pauses and one static binary matter more than anywhere else in
the system. The reporting service stays TypeScript; there the database is the bottleneck.

## What it does

- **Lamp changes.** Each PLC keeps a change counter and the time of the last change. When the
  counter moves, the gateway publishes the colour with the PLC's own timestamp, not the poll
  time. On (re)connect it publishes the current colour, as the contract asks.
- **Part counts.** Good, scrap and rework counters (ISO 22400 GQ, SQ, RQ) are cumulative in the PLC. The gateway turns them into counts per
  15-second window aligned to the wall clock; a product change closes the window early. A
  counter that goes backwards was reset (PLC restart); one that passes 2³² wraps.
- **A PLC that does not answer** (exception, timeout) is reported as nothing at all: whether it
  lost power is for the EMS to say. Its counter keeps its baseline, so parts are not lost.
- **State survives restarts.** Per-machine state (sequence number, counter baselines, the open
  window) is stored in the same SQLite transaction as the messages it produced.
- **At-least-once.** After every reconnect the gateway resends every row the broker has not
  acknowledged. The MQTT client drops unacknowledged packets on a clean session, so the outbox
  is the only source of truth. Duplicates are fine: the receiver is idempotent on
  `(machine, ts, seq)`.

## Register map (holding registers, unit id = position in the asset register + 1)

| Register | Content |
|---|---|
| 0 | Lamp: 0 off, 1 green, 2 yellow, 3 red, 4 blue, 5 white |
| 1 | Product index into the machine's product list |
| 2–3 | Good parts, u32 |
| 4–5 | Scrap, u32 |
| 6–9 | Last lamp change, ms since epoch, u64 |
| 10 | Lamp change counter, u16 |
| 11–12 | Rework, u32 |

## Measured

On the same laptop as the rest of the lab, 200 PLCs (simulated by `machine-app` in
`MODE=gateway`), 8 Modbus connections:

- One poll of all 200 PLCs takes 31–36 ms.
- Machine lamp change to the dashboard's floor plan repainted: p50 90 ms, p95 144 ms
  (`tools/e2e-latency.mjs`, 100 changes). Polling is most of it; publishing directly from the
  machine simulator, without a gateway, measured p50 31 ms.
- **Broker stopped for 60 s** while the plant kept running: 420 messages waited in the outbox;
  after the broker came back, every one was acknowledged, and the 564 messages the gateway
  enqueued during the test equal the 564 rows the reporting service inserted: nothing lost,
  nothing doubled. A 30 s outage drained 528 ms after the broker started.

One bug worth recording: the first outbox used `integer primary key` without `autoincrement`.
When every row had been acknowledged and deleted, SQLite reused id 1, and the sender (which
reads `id > last sent`) skipped everything after that: exactly half the messages stayed
behind. `autoincrement` fixed it; a test now covers it.

## Run

```sh
docker compose up -d gateway                    # with the stack
cargo test                                      # 10 tests: register parsing, change detection,
                                                # windows, rework, counter reset/wrap, offline, outbox
MODBUS_ADDR=127.0.0.1:5020 MQTT_HOST=127.0.0.1 cargo run --release
curl localhost:8082/                            # status: outbox, PLCs answering, published, acked
```

| Variable | Default | |
|---|---|---|
| `MODBUS_ADDR` | `127.0.0.1:5020` | PLC network (here: the simulator) |
| `MQTT_HOST`, `MQTT_PORT` | `127.0.0.1`, `1883` | Broker |
| `POLL_MS` | `100` (compose: 50) | Poll interval |
| `CONNECTIONS` | `4` (compose: 8) | Parallel Modbus connections |
| `WINDOW_S` | `15` | Part count window |
| `OUTBOX` | `outbox.db` | SQLite file (compose: a volume) |
| `ASSETS` | `../contract/assets/plant-sg01.json` | Asset register |
| `STATUS_PORT` | `8082` | Status endpoint |
