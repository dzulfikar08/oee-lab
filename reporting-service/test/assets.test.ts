// Loading the asset register and the reason catalogue again (every service start does) must not
// use up id sequence numbers: when ids were smallint, a plant restarted a few hundred times ran out.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { freshDb } from "./helpers";
import { loadAssets, loadReasons } from "../src/migrate";
import type { Sql } from "../src/db";

let sql: Sql;
beforeAll(async () => {
  sql = await freshDb("oee_test_assets");
}, 120_000);
afterAll(() => sql.end());

const seqs = async () =>
  (
    await sql`
  select (select last_value from machine_id_seq) m, (select last_value from line_id_seq) l,
         (select last_value from area_id_seq) a, (select last_value from product_id_seq) p,
         (select last_value from feeder_id_seq) f, (select last_value from reason_code_id_seq) r`
  )[0];

test("reloading the register and the catalogue takes no new ids", async () => {
  const before = await seqs();
  await loadAssets(sql);
  await loadReasons(sql);
  await loadAssets(sql);
  expect(await seqs()).toEqual(before);
  const [{ n, max }] = await sql`select count(*)::int n, max(id)::int max from machine`;
  expect(max).toBe(n);
});
