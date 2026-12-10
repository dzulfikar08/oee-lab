# OEE lab

**Event-driven OEE for 200 machines, with definitions you can change without rewriting history.**

A working lab for a plant's overall equipment effectiveness: simulated machines publish
tower-lamp changes and part counts over MQTT, a reporting service stores the raw events in
TimescaleDB and computes OEE per hour, shift, day and week, and a floor dashboard updates live.
What a lamp colour means, and whether a state counts against OEE, are versioned rows, so the
business can change a definition and every past report stays reproducible.

**Stack:** TypeScript, Bun, Hono v5, Rust (edge gateway: Modbus TCP, MQTT, SQLite outbox),
NATS JetStream (with its MQTT gateway), TimescaleDB on PostgreSQL 17, SolidJS, TanStack Query,
Docker Compose.

- **From PLC to screen, nothing lost:** a Rust edge gateway polls 200 PLCs over Modbus every
  50 ms and forwards through a disk outbox; a lamp change reaches the floor plan in 90 ms (p50).
  With the broker stopped for a minute, every buffered message arrived afterwards, none twice.
- **Know where to go:** a layout designer to draw the hall, machines and walkways; when a lamp
  turns red the floor screen draws the walk there from maintenance, with the distance.
- **Fast reports from rollups:** plant OEE by shift for a week in 34 ms, by day for a month in
  141 ms and by week for six months in 0.7 s (7.2 million raw events), 19 to 30× faster than
  computing from raw events, with identical results.
- **Definitions as data, facts from the right source:** changing what a lamp colour means is one
  new row with a validity date, and any report can be recomputed under any earlier version. Power
  loss is judged by the energy monitoring system, and stop reasons follow ISO 22400 and ISO 14224,
  so the failure log is ready for reliability work and predictive maintenance.

Measured on a laptop (Ryzen 5 PRO 4650U, 31 GB RAM), all services in Docker.

**Code:** https://github.com/dzulfikar08/oee-lab

Screenshots (2x, in `docs/screenshots/`): `floor-map.png` (live floor plan with a route),
`layout-editor.png` (layout designer), `floor-power-trip.png` (a breaker trip, as the EMS reports it),
`counts.png` (live count board: target, good, scrap, rework), `floor.png` (line cards), `side-by-side.png`
(machine panel and dashboard), `oee-shift.png` and `oee-day.png` (OEE per period),
`losses.png` (lost time by state, by stop reason and by ISO 14224 failure mechanism),
`timeline.png` (line timeline), `definitions-before.png` and
`definitions-after.png` (a backdated definition change), `laptop-oee.png`.
