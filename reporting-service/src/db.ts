import postgres from "postgres";

// One database per plant on the central PostgreSQL: oee_<site>. With a standby (db-2) the URL
// names both servers and target_session_attrs=read-write: whichever is the primary now.
const SITE_ = process.env.SITE ?? "sg01";
export const DATABASE_URL = process.env.DATABASE_URL ?? `postgres://oee:oee@localhost:5433/oee_${SITE_.replaceAll("-", "_")}`;

// Creates the plant's database on first start (the server's maintenance database, postgres,
// is where CREATE DATABASE runs). The schema comes from the migrations.
export async function ensureDatabase(url = DATABASE_URL) {
  // not new URL(): with a standby the URL lists two hosts (db:5432,db-2:5432), which it refuses
  const m = url.match(/^(.*\/)([^/?]+)(\?.*)?$/);
  const name = decodeURIComponent(m?.[2] ?? "");
  if (!m || !/^[a-z0-9_]+$/.test(name)) throw new Error(`database name must be [a-z0-9_]: ${name}`);
  const admin = postgres(`${m[1]}postgres${m[3] ?? ""}`, { max: 1, onnotice: () => {} });
  try {
    // On a fresh volume the database image sets itself up first and refuses TCP connections
    // meanwhile (it passes pg_isready all the same): wait instead of exiting.
    let row;
    for (let i = 0; ; i++) {
      try {
        [row] = await admin`select 1 from pg_database where datname = ${name}`;
        break;
      } catch (e) {
        if (i >= 60 || (e as { code?: string }).code !== "ECONNREFUSED") throw e;
        if (i % 5 === 0) console.log("waiting for the database to accept connections");
        await Bun.sleep(1000);
      }
    }
    if (!row) {
      await admin.unsafe(`create database ${name}`);
      console.log(`created database ${name}`);
    }
  } finally {
    await admin.end();
  }
}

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
