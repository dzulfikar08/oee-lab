import postgres from "postgres";
import { connect, DATABASE_URL, type Sql } from "../src/db";
import { migrate } from "../src/migrate";

// Each test file gets a fresh database next to the real one.
export async function freshDb(name: string): Promise<Sql> {
  const maint = new URL(DATABASE_URL);
  maint.pathname = "/postgres";   // the server's maintenance database: no plant database needed
  const admin = postgres(maint.toString(), { max: 1, onnotice: () => {} });
  await admin.unsafe(`drop database if exists ${name} with (force)`);
  await admin.unsafe(`create database ${name}`);
  await admin.end();
  const url = new URL(DATABASE_URL);
  url.pathname = `/${name}`;
  const sql = connect(url.toString(), 4);
  await migrate(sql);
  return sql;
}

export const near = (a: number | null, b: number, eps = 1e-9) => a !== null && Math.abs(a - b) < eps;
