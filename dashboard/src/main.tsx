// Entry point. The plant's timezone and shift calendar have to be known before any formatter
// is built, so they are read first and the app is loaded after.
import { SITE, API, plant } from "./site";

if (!SITE) {
  (await import("./overview")).start();
} else {
  const meta = await fetch(`${API}/meta`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (meta?.plant) {
    plant.code = meta.plant.code;
    plant.timezone = meta.plant.timezone;
    plant.dayStartH = Number(String(meta.plant.day_start).split(":")[0]);
    plant.shiftHours = meta.plant.shift_hours;
  }
  (await import("./app")).start();
}
