# OEE lab

**Event-driven OEE for 200 machines, with definitions you can change without rewriting history.**

A working lab for a plant's overall equipment effectiveness: simulated machines publish
tower-lamp changes and part counts over MQTT, a reporting service stores the raw events in
TimescaleDB and computes OEE per hour, shift, day and week, and a floor dashboard updates live.
What a lamp colour means, and whether a state counts against OEE, are versioned rows, so the
business can change a definition and every past report stays reproducible.

**Stack:** TypeScript, Bun, Hono v5, NATS JetStream (with its MQTT gateway), TimescaleDB on
PostgreSQL 17, SolidJS, TanStack Query, Docker Compose.

- **Live and event-driven:** a lamp set on a machine shows on the dashboard's floor plan in
  30 ms (p50, 45 ms p95), measured from machine publish to repaint in a real browser; ingest
  is idempotent at 15,300 messages/s end to end, with a dead-letter stream for bad messages.
- **Know where to go:** a layout designer to draw the hall, machines and walkways; when a lamp
  turns red the floor screen draws the walk there from maintenance, with the distance.
- **Fast reports from rollups:** plant OEE by shift for a week in 30 ms and by day for a month
  in 97 ms on six months of history (7.2 million events), 10 to 16× faster than computing from
  raw events, with identical results.
- **Definitions as data, facts from the right source:** changing what a lamp colour means is one
  new row with a validity date, and any report can be recomputed under any earlier version. When
  the power goes off, the energy monitoring system decides, not a guess from dark lamps.

Measured on a laptop (Ryzen 5 PRO 4650U, 31 GB RAM), all services in Docker.

**Code:** https://github.com/dzulfikar08/oee-lab

Screenshots (2x, in `docs/screenshots/`): `floor-map.png` (live floor plan with a route),
`layout-editor.png` (layout designer), `floor-power-trip.png` (a breaker trip, as the EMS reports it),
`floor.png` (line cards), `side-by-side.png`
(machine panel and dashboard), `oee-shift.png` and `oee-day.png` (OEE per period),
`losses.png` (downtime Pareto and line timeline), `definitions-before.png` and
`definitions-after.png` (a backdated definition change), `laptop-oee.png`.
