# OEE lab

**Event-driven OEE for 200 machines, with definitions you can change without rewriting history.**

A working lab for a plant's overall equipment effectiveness: simulated machines publish
tower-lamp changes and part counts over MQTT, a reporting service stores the raw events in
TimescaleDB and computes OEE per hour, shift, day and week, and a floor dashboard updates live.
What a lamp colour means, and whether a state counts against OEE, are versioned rows, so the
business can change a definition and every past report stays reproducible.

**Stack:** TypeScript, Bun, Hono v5, NATS JetStream (with its MQTT gateway), TimescaleDB on
PostgreSQL 17, SolidJS, TanStack Query, Docker Compose.

- **Live and event-driven:** a lamp set on a machine shows on the dashboard in 30 ms (p50,
  57 ms p95), measured from machine publish to repainted tile in a real browser. No polling.
- **Fast reports from rollups:** plant OEE by shift for a week in 30 ms and by day for a month
  in 97 ms on six months of history (7.2 million events), 10 to 16× faster than computing from
  raw events, with identical results.
- **Definitions as data:** changing "white lamp = no order" is one new row with a validity date;
  any report can be recomputed under any earlier version, and raw events are never edited.
- **Three apps, one contract:** machine, reporting and dashboard apps share only MQTT topics and
  JSON Schemas; invalid messages go to a dead-letter stream; ingestion is idempotent at
  15,300 messages/s end to end.

Measured on a laptop (Ryzen 5 PRO 4650U, 31 GB RAM), all services in Docker.

**Code:** https://github.com/dzulfikar08/oee-lab

Screenshots (2x, in `docs/screenshots/`): `floor.png` (live board), `side-by-side.png`
(machine panel and dashboard), `oee-shift.png` and `oee-day.png` (OEE per period),
`losses.png` (downtime Pareto and line timeline), `definitions-before.png` and
`definitions-after.png` (a backdated definition change), `laptop-oee.png`.
