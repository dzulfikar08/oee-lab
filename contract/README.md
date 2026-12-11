# Contract: machines ↔ reporting

This folder is the only thing the machine team and the reporting team share. Neither app
imports code from the other. If a change is needed here, both teams agree on it first.

## Transport

- Machines publish **MQTT 3.1.1, QoS 1** to the plant broker on port 1883. The broker is
  NATS with its built-in MQTT gateway, so every MQTT topic is also a NATS subject
  (`/` becomes `.`).
- Messages are UTF-8 JSON, one message per publish.
- Delivery is at least once. A message may arrive twice (a retry after a lost PUBACK, an
  edge reconnect). Consumers must be idempotent on `(machine, ts, seq)`.

## Topics

```
oee/v1/{site}/{area}/{line}/{machine}/state     lamp colour changed      (schemas/lamp-state.v1.json)
oee/v1/{site}/{area}/{line}/{machine}/count     parts made in a window   (schemas/part-count.v1.json)
oee/v1/{site}/{area}/{line}/{machine}/reason    why a machine stopped    (schemas/stop-reason.v1.json)
```

State and count messages come from the edge gateway (which reads the machines' PLCs); reasons
come from the line HMI, where operators enter them.

| Part | Example | Rule |
|---|---|---|
| `oee/v1` | `oee/v1` | Namespace and major version. A breaking change gets `oee/v2` and both run side by side for a while. |
| `site` | `sg01` | Lower case, `[a-z0-9-]` |
| `area` | `moulding` | From the asset register |
| `line` | `im-l1` | From the asset register |
| `machine` | `IM-001` | Asset code, `[A-Z]{2,4}-[0-9]{3}`. Must equal `machine` in the payload. |

The energy monitoring system (EMS) publishes the state of each electrical feeder on

```
oee/v1/{site}/energy/ems/{feeder}/power    feeder energized or not, and why (schemas/power-state.v1.json)
```

No dots or spaces in any level (NATS would turn a `.` into `//`).

As NATS subjects: `oee.v1.sg01.moulding.im-l1.IM-001.state`, which is what publishers use, on
the plant's own NATS (a leaf node of the central one). That server puts each machine in one of
four partitions, `oee.<0..3>.v1.sg01....` (streams `PLANT_0..3`; centrally `OEE_SG01_0..3`), so
consumers accept an optional partition token after `oee`. Subscribe with `oee.*.v1.sg01.>`
for one plant or `oee.*.v1.sg01.moulding.>` for one area.

## Payloads

All four schemas are JSON Schema 2020-12 with `additionalProperties: false`. The `schema`
field names the payload version (`oee.lamp-state/1`, `oee.part-count/1`); a new optional
field is a minor change and keeps the version, anything else is a new version.

```json
{ "schema": "oee.lamp-state/1", "machine": "IM-001", "seq": 4182,
  "ts": "2026-12-10T06:02:11.512+08:00", "color": "RED", "product": "P-101" }
```

```json
{ "schema": "oee.part-count/1", "machine": "IM-001", "seq": 4183,
  "ts": "2026-12-10T06:00:00.000+08:00", "window_s": 300, "product": "P-101", "good": 11, "reject": 0, "rework": 1 }
```

```json
{ "schema": "oee.power-state/1", "feeder": "UTIL-IN", "seq": 88120,
  "ts": "2026-12-10T14:02:07.200+08:00", "energized": false, "cause": "UTILITY", "voltage_v": 0 }
```

```json
{ "schema": "oee.stop-reason/1", "machine": "IM-001", "seq": 4190, "ts": "2026-12-10T06:20:00.000+08:00",
  "stop_ts": "2026-12-10T06:02:11.512+08:00", "reason": "F-HYD",
  "failure": { "mode": "ELU", "mechanism": "1.1", "cause": "3.4" }, "item": "Hydraulic pump" }
```

- `color` is the raw lamp colour. It never carries a business meaning ("breakdown", "no
  order"): what a colour means is a reporting decision that changes over time.
- `seq` rises per machine. Together with `machine` and `ts` it identifies a message.
- A machine publishes its current colour once on every (re)connect.
- The EMS reports each feeder on every change and at least every 5 minutes. `cause` is
  required when `energized` is false and forbidden when it is true: `UTILITY` (supply lost at
  the incomer), `TRIP` (protection tripped), `ISOLATED` (switched off on purpose), `UNKNOWN`.
  A meter downstream of a dead feeder reports `UNKNOWN`; the receiver takes the cause from the
  highest dead feeder. A report is trusted for 15 minutes; after that the power state is unknown.
- A machine without power publishes nothing. When power returns it publishes its current
  colour, as on any reconnect.
- A stop reason names its stop by `stop_ts`; the receiver attaches it to the machine's latest
  lamp change at or before `stop_ts + 5 s`. A newer message for the same stop replaces the
  older one. `reason` is a code from `reasons/catalogue.json`; `failure` uses ISO 14224:2016
  codes (failure mode, failure mechanism, failure cause), and the schema accepts no others.
- Quantities follow ISO 22400-2: `good` is the good quantity (GQ, right the first time),
  `reject` the scrap quantity (SQ), `rework` the rework quantity (RQ). Produced quantity
  PQ = good + reject + rework. `rework` was added later as an optional field (a minor change,
  so the payload stays `oee.part-count/1`); a message without it means 0.
- Count windows are aligned to the wall clock (every 15 s live, 5 min in history) and
  never cross an hour boundary; `ts` is the start of the window.

## What the receiver does with a bad message

Messages that fail validation are not dropped silently. The reporting service moves them
to the NATS subject `oee.dlq.{site}.{reason}` (stream `OEE_DLQ`, kept 30 days) with headers
`Oee-Error`, `Oee-Error-Detail` and `Oee-Original-Subject`. Reasons: `bad_subject`,
`bad_json`, `schema`, `topic_mismatch`, `future_ts` (more than 5 minutes ahead),
`unknown_reference` (machine, product or feeder not in the asset register).

## History in bulk

For backfills and historian exports the same messages go in a file, one per line
(NDJSON), with their topic:

```json
{"topic": "oee/v1/sg01/moulding/im-l1/IM-001/state", "payload": { ... }}
```

The reporting side validates every line against the same schemas.

## Stop reason catalogue

`reasons/catalogue.json`: the plant's 21 stop reasons, each tied to an ISO 22400-2 time
element (ADOT, AUST, ADET, PDOT), and for failures a default ISO 14224 failure mode and
mechanism. It also lists the ISO 14224 codes the schemas accept. Only codes confirmed from
public sources are included; descriptions are ours. Extend it from the standard itself.

## Asset register

One register per plant: `assets/plant-sg01.json` (Singapore, 200 machines) and
`assets/plant-mx01.json` (Monterrey, 60 machines). Each lists the site, its timezone, the start
of its production day, the shifts, the feeders (utility incomer and main panels) and which
feeder each machine hangs on, the areas, lines, machines, the products each makes and
their nominal cycle time. It stands in for the ERP/MES master data both sides read. They are
generated by `tools/gen-assets.ts` (deterministic). `tools/gen-load-plant.ts N` makes a
synthetic plant `ld01` of N machines for the scale test (not committed). Machines that speak IPC-CFX (the SMT area)
carry their CFX handle in `cfx` (e.g. `sg01.smt-l1.SMT-001`): the edge gateway skips them and
the [`cfx-adapter`](../cfx-adapter/README.md) maps their CFX messages to this contract.
