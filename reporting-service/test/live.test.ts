// The live path's rules in the LiveHub: a change is shown once, an older one never replaces a
// newer one, and the archive watermark says how far the database is behind the screen.
import { describe, expect, test } from "bun:test";
import { LiveHub } from "../src/live";

const nc = {
  published: [] as string[],
  publish(s: string) {
    this.published.push(s);
  },
};
const codes = new Map([[1, "M-001"]]);
const row = (ts: string, seq: number, color_id: number) => ({ machine_id: 1, ts: new Date(ts), seq, color_id, product_id: null });

describe("live hub", () => {
  test("shows a change once, keeps the newer state, and tracks the archive", () => {
    const hub = new LiveHub();
    const seen: string[] = [];
    hub.subscribe((e, d) => seen.push(`${e}:${(d as { color_id?: number }).color_id}`));
    // @ts-expect-error a stand-in for the NATS connection
    hub.showStates(nc, [row("2026-12-11T10:00:05Z", 2, 3)], codes);
    // @ts-expect-error same
    hub.showStates(nc, [row("2026-12-11T10:00:05Z", 2, 3)], codes); // the same message again
    // @ts-expect-error same
    hub.showStates(nc, [row("2026-12-11T10:00:01Z", 1, 1)], codes); // older, arriving late
    expect(seen).toEqual(["state:3"]);
    expect(nc.published).toEqual(["oee.live.v1.sg01.M-001"]);
    expect(hub.states.get(1)?.color_id).toBe(3);
    // the database has committed up to the first change only: 4 s behind the screen
    hub.archived([row("2026-12-11T10:00:01Z", 1, 1)]);
    expect(hub.archiveLag().behind_s).toBe(4);
    hub.archived([row("2026-12-11T10:00:05Z", 2, 3)]);
    expect(hub.archiveLag().behind_s).toBe(0);
  });
});
