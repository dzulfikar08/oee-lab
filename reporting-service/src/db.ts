import postgres from "postgres";

export const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://oee:oee@localhost:5433/oee";

export function connect(url = DATABASE_URL, max = 10) {
  return postgres(url, {
    max,
    onnotice: () => {},
    // Custom plans always: report ranges decide which chunks to read, and a generic plan
    // (used after five runs of a prepared statement) made a 30-day report 80x slower.
    connection: { TimeZone: "UTC", application_name: "oee-reporting", plan_cache_mode: "force_custom_plan" },
    // count(*) and sums come back as int8; every value here fits a JS number.
    types: { bigint: { to: 20, from: [20], serialize: (x: number) => String(x), parse: (x: string) => Number(x) } },
  });
}

export type Sql = ReturnType<typeof connect>;
