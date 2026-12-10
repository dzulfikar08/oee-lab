# Dashboard (floor apps team)

SolidJS and TanStack Query (Solid Query). Talks only to the reporting API under `/api`.

| View | What it answers |
|---|---|
| Floor | Which machines are in which state right now, and how the shift is going. Made for a 1920×1080 wall screen. |
| OEE | OEE per hour, shift, day or week, with Availability, Performance and Quality, per plant or machine, under any definition version. |
| Losses | Where the time went: lost time by state (Pareto), the machines that lost most, and a timeline of every lamp state on a line. |
| Definitions | What each lamp colour means and how each state counts. Changes add a versioned row; the effect on past reports is shown side by side. |

## Live data without polling

`src/live.ts` opens one `EventSource` on `/api/stream`. The server sends a snapshot, then
every committed lamp change. Each one is written into the TanStack Query cache
(`setQueryData(['live'])`), so the board re-renders only the tile that changed. When the
server says the hourly rollup moved, report queries are invalidated and refetch if they
are on screen; when a definition changes, definitions and reports refetch. No component
sets a refresh interval.

The header shows the measured delay from the machine's timestamp to this browser
(`window.__oeeLatency` holds the samples).

## Design

Dark, for wall screens in a lit hall: less glare, and the lamp colours stay the only strong
colours on screen. Charts use one neutral ink; colour appears only where it means a lamp.
IBM Plex Sans (with its condensed width for the dense machine tiles), self-hosted so the
board works on a plant network without internet. Selects and the date-hour picker are
styled components on Kobalte's accessible primitives (keyboard, focus, screen readers).

## Run

```sh
docker compose up dashboard          # http://localhost:8080
bun install && bun run dev           # dev server on :5173, proxies /api to :8787
```
