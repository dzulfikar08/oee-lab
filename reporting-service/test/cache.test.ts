// The shared report cache: one query for many viewers, the previous result while a new one runs.
import { expect, test } from "bun:test";
import { SharedCache } from "../src/cache";

test("viewers asking at once share one query", async () => {
  const cache = new SharedCache();
  let runs = 0;
  const q = async () => {
    runs++;
    await Bun.sleep(20);
    return { oee: 0.5 };
  };
  const all = await Promise.all(Array.from({ length: 50 }, () => cache.get("/report?a=1", q)));
  expect(runs).toBe(1);
  expect(JSON.parse(all[0].body)).toEqual({ oee: 0.5 });
  expect((await cache.get("/report?a=1", q)).cache).toBe("hit");
});

test("after a rollup: the previous result at once, one recomputation, then the new one", async () => {
  const cache = new SharedCache();
  let runs = 0;
  const q = async () => {
    runs++;
    await Bun.sleep(20);
    return runs;
  };
  await cache.get("k", q);
  cache.invalidate();
  const during = await Promise.all(Array.from({ length: 10 }, () => cache.get("k", q)));
  expect(during.every((r) => r.cache === "stale" && r.body === "1")).toBe(true);
  expect(runs).toBe(2);
  await Bun.sleep(40);
  expect(await cache.get("k", q)).toEqual({ body: "2", cache: "hit" });
});

test("a new definition drops the stored results", async () => {
  const cache = new SharedCache();
  let runs = 0;
  const q = async () => ++runs;
  await cache.get("k", q);
  cache.invalidate(true);
  expect(await cache.get("k", q)).toEqual({ body: "2", cache: "miss" });
});

test("a failed query is not kept; a failed recomputation keeps the previous result", async () => {
  const cache = new SharedCache();
  // bun-types declare rejects.toThrow() as void, but it returns a promise that must be awaited.
  // eslint-disable-next-line @typescript-eslint/await-thenable -- see the line above
  await expect(
    cache.get("k", async () => {
      throw new Error("db down");
    }),
  ).rejects.toThrow("db down");
  expect((await cache.get("k", async () => 1)).cache).toBe("miss");
  cache.invalidate();
  expect(
    (
      await cache.get("k", async () => {
        throw new Error("db down");
      })
    ).body,
  ).toBe("1");
  await Bun.sleep(5);
  expect((await cache.get("k", async () => 2)).body).toBe("1"); // stale, recomputing
  await Bun.sleep(5);
  expect(await cache.get("k", async () => 3)).toEqual({ body: "2", cache: "hit" });
});

test("the least recently used entries go first when it is full", async () => {
  const cache = new SharedCache(2);
  for (const k of ["a", "b", "c"]) await cache.get(k, async () => k);
  expect(cache.size).toBe(2);
  expect((await cache.get("c", async () => "c")).cache).toBe("hit");
  expect((await cache.get("a", async () => "a")).cache).toBe("miss");
});
