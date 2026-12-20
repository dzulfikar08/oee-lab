# Machine app (edge team)

Simulates the plant's machines, the operators at the line HMIs, and the energy monitoring
system's meters. It talks to the rest of the system through MQTT messages that follow
[`../contract`](../contract), and (in the default `MODE=gateway`) through Modbus TCP registers
that the [Rust edge gateway](../edge-gateway) reads. It does not know about the database,
the reports or the dashboard.

- `src/model.ts`: one machine. A five-colour tower lamp driven by a small state model (run,
  minor stops, breakdowns, changeovers, waiting), a shift schedule per line (some lines run
  three shifts six days a week, some two shifts on weekdays, some round the clock), a speed
  and reject rate per machine. Seeded, so a machine behaves the same in history and live.
- `src/main.ts`: live mode.
  - `MODE=gateway` (default in compose): every machine is a PLC with a Modbus TCP register
    image on port 5020 (unit id = machine number; map in the gateway's README). A PLC without
    power answers with exception 0x0B. The edge gateway publishes.
  - `MODE=direct`: one MQTT connection per line publishes lamp changes as they happen and part
    counts every 15 s; about 1 % of messages twice, to exercise idempotent ingestion.
  - In both modes the SMT machines (a `cfx` handle in the asset register) are IPC-CFX
    endpoints instead (`src/cfx.ts`): over AMQP 1.0 to RabbitMQ's exchange `cfx` they send
    `RecipeActivated` when the product changes, `StationStateChanged` (SEMI E10 codes) on every
    lamp change and `WorkCompleted` with a Pass or Fail per unit. Rework is not reported for them.
  - Operators: for most stops someone enters a reason on the HMI a little later, published as
    `.../reason`; for failures, maintenance adds the ISO 14224 cause afterwards. Each machine
    has a weak spot that keeps failing (a pattern for predictive maintenance to find).
- The EMS: the same process plays the energy monitoring system. It reports each feeder
  (utility incomer, one main panel per area) every minute and on every change, on its own
  MQTT connection. When a feeder loses power, the machines below it stop mid-state and
  publish nothing until power returns; then they come back with their alarm lamp on.
- `src/backfill.ts`: writes months of history (machines and EMS, with utility outages,
  breaker trips and a monthly planned isolation) as NDJSON in the contract's bulk format.
- `public/index.html`: the edge panel on port 8081. Shows each machine's lamp as the
  simulator sees it, lets you set a lamp by hand, give the reason for a stop (with ISO 14224
  failure mode, mechanism, cause and the part that failed), cut the power (utility outage, or a
  breaker trip on one panel), make the EMS stop reporting, and send a malformed message to
  test the dead-letter path. It is fed by this process's own event stream, not by the broker.

## Run

```sh
docker compose up machines-sg01       # with the rest of the stack (machines-mx01 for mx01)
bun install && bun src/main.ts        # or locally, broker on localhost:1883
```

| Variable         | Default                         |                                                                                                       |
| ---------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `SITE`           | `sg01`                          | which plant's register (`contract/assets/plant-<site>.json`) to simulate; `ASSETS` overrides the path |
| `MQTT_URL`       | `mqtt://localhost:1883`         | The plant's broker (its NATS leaf node)                                                               |
| `CFX_URL`        | `amqp://oee:oee@localhost:5672` | RabbitMQ, for the CFX machines                                                                        |
| `MODE`           | `direct` (compose: `gateway`)   | Who publishes machine data: the simulator, or the edge gateway via Modbus                             |
| `MODBUS_PORT`    | `5020`                          | PLC register image (gateway mode)                                                                     |
| `MACHINES`       | `200`                           | How many machines from the asset register                                                             |
| `LIVELY`         | `20`                            | Divides state durations, so the board moves faster than a real plant                                  |
| `COUNT_WINDOW_S` | `15`                            | Part count window                                                                                     |
| `DUP_RATE`       | `0.01`                          | Share of messages published twice                                                                     |
| `UI_PORT`        | `8081`                          | Edge panel                                                                                            |

History, piped straight into the reporting team's importer:

```sh
docker compose run --rm -T machines-sg01 bun src/backfill.ts --months 6 \
  | docker compose run --rm -T reporting-sg01 bun src/import.ts
```

Test tools: `tools/handcheck.ts` (a hand-checked shift through the whole stack) and
`tools/burst.ts` (ingest throughput with zero-part counts timestamped now).

Options: `--months 6` or `--days 14`, `--machines 200`, `--end 2026-12-10T00:00:00Z`,
`--window 300` (count window in seconds).
