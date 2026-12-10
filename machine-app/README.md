# Machine app (edge team)

Simulates the plant's machines and publishes what their tower lamps and part counters do.
It talks to the rest of the system through one thing only: MQTT messages that follow
[`../contract`](../contract). It does not know about the database, the reports or the dashboard.

- `src/model.ts`: one machine. A five-colour tower lamp driven by a small state model (run,
  minor stops, breakdowns, changeovers, waiting), a shift schedule per line (some lines run
  three shifts six days a week, some two shifts on weekdays, some round the clock), a speed
  and reject rate per machine. Seeded, so a machine behaves the same in history and live.
- `src/main.ts`: live mode. One MQTT connection per line (like one edge gateway per line),
  QoS 1, every lamp change published as it happens, part counts every 15 s. About 1 % of
  messages are published twice on purpose, to exercise idempotent ingestion.
- The EMS: the same process plays the energy monitoring system. It reports each feeder
  (utility incomer, one main panel per area) every minute and on every change, on its own
  MQTT connection. When a feeder loses power, the machines below it stop mid-state and
  publish nothing until power returns; then they come back with their alarm lamp on.
- `src/backfill.ts`: writes months of history (machines and EMS, with utility outages,
  breaker trips and a monthly planned isolation) as NDJSON in the contract's bulk format.
- `public/index.html`: the edge panel on port 8081. Shows each machine's lamp as the
  simulator sees it, lets you set a lamp by hand, cut the power (utility outage, or a
  breaker trip on one panel), make the EMS stop reporting, and send a malformed message to
  test the dead-letter path. It is fed by this process's own event stream, not by the broker.

## Run

```sh
docker compose up machines            # with the rest of the stack
bun install && bun src/main.ts        # or locally, broker on localhost:1883
```

| Variable | Default | |
|---|---|---|
| `MQTT_URL` | `mqtt://localhost:1883` | Broker |
| `MACHINES` | `200` | How many machines from the asset register |
| `LIVELY` | `20` | Divides state durations, so the board moves faster than a real plant |
| `COUNT_WINDOW_S` | `15` | Part count window |
| `DUP_RATE` | `0.01` | Share of messages published twice |
| `UI_PORT` | `8081` | Edge panel |

History, piped straight into the reporting team's importer:

```sh
docker compose run --rm -T machines bun src/backfill.ts --months 6 \
  | docker compose run --rm -T reporting bun src/import.ts
```

Test tools: `tools/handcheck.ts` (a hand-checked shift through the whole stack) and
`tools/burst.ts` (ingest throughput with zero-part counts timestamped now).

Options: `--months 6` or `--days 14`, `--machines 200`, `--end 2026-12-10T00:00:00Z`,
`--window 300` (count window in seconds).
