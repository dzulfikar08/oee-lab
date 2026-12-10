// The plant this page shows: the first segment of the path, e.g. /sg01/#/floor. Each plant has
// its own reporting service and database; the dashboard server forwards /api/<site>/... to it.
// The root path, /, is the overview of all plants.
export const SITE: string | null = location.pathname.split("/").filter(Boolean)[0] ?? null;
export const API = `/api/${SITE}`;

// Filled from the plant's /meta before the app loads (main.tsx): times are shown in the
// plant's timezone and shifts follow its calendar.
export const plant = { code: SITE ?? "", timezone: "UTC", dayStartH: 6, shiftHours: 8 };

export type PlantInfo = { site: string };
export const plants = (): Promise<PlantInfo[]> => fetch("/plants").then((r) => r.json());
