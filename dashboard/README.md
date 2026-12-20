# Dashboard (floor apps team)

SolidJS and TanStack Query (Solid Query). Talks only to the plants' reporting APIs, under
`/api/<site>/`. Each plant is its own page, `/<site>/` (times in the plant's timezone, shifts
from its calendar, read from its `/meta` before the app loads); `/` shows all plants side by
side. The container's `server.ts` forwards `/api/<site>/...` to that plant's reporting service,
listed in `PLANTS` (`sg01=http://reporting-sg01:8787,mx01=...`).

| View             | What it answers                                                                                                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| All plants (`/`) | Each plant's OEE of the production day and the shift so far, with A, P and Q, the target, and how many machines run right now, each in the plant's own calendar.                                                                         |
| Floor            | Where the breakdowns are right now and how to walk there: a floor plan with live lamp colours and routes along the walkways, or the same machines as cards per line. Made for a 1920×1080 wall screen.                                   |
| Counts           | The count board: per line and machine for this shift, target to date, good, difference, scrap, rework and quality ratio, updating live.                                                                                                  |
| OEE              | OEE per hour, shift, day or week, with Availability, Performance and Quality, per plant or machine, under any definition version.                                                                                                        |
| Losses           | Where the time went and why: lost time by state and by stop reason (with its ISO 22400 time element), failures by ISO 14224 mechanism with a CSV failure log, the machines that lost most, and a timeline of every lamp state on a line. |
| Layout           | The floor plan designer: place machines, draw walkways and halls, mark start points. Saved as revisions.                                                                                                                                 |
| Definitions      | What each lamp colour means and how each state counts. Changes add a versioned row; the effect on past reports is shown side by side.                                                                                                    |

## Power

The EMS decides about power, never the lamps. `useMachinePower()` applies the same rule as the
reports: a dead feeder upstream wins, a report older than the plant's staleness limit means
"unknown". Machines without power go dark on the map and the cards and leave the breakdown list;
a banner names the dead feeder and the cause, or says plainly that there is no EMS data.

## Live data without polling

`src/live.ts` opens one `EventSource` on `/api/stream`. The server sends a snapshot, then
every committed lamp change. Each one is written into the TanStack Query cache
(`setQueryData(['live'])`), so the board re-renders only the tile that changed. When the
server says the hourly rollup moved (EMS reports arrive the same way, into a `['power']` cache), report queries are invalidated and refetch if they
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
docker compose up dashboard          # http://localhost:8080 (all plants), /sg01/, /mx01/
bun install && bun run dev           # dev server on :5173 (/sg01/), proxies /api/sg01 to :8787
```
