// Shared report cache. Every open report page refetches after a rollup (at most every 15 s per
// browser), and the dashboard asks for whole hours, so viewers of the same page ask for the same
// URL. Without this, N viewers ran N copies of each query on the plant's PostgreSQL.
//
// The first request for a report runs its queries; requests arriving meanwhile wait for the same
// result. After a rollup refresh the stored result is out of date: the next request starts one
// recomputation and, like everyone else until it lands, gets the previous result at once. So a
// report costs one run at a time however many people watch, and a slow one (the failure log
// takes seconds) never makes a viewer wait once it has been computed. A new definition changes
// what past numbers mean, so it drops everything instead.
// REPORT_CACHE=off turns it off (to measure without it).
type Entry = { gen: number; at: number; body: string | null; pending: Promise<string> | null };

export class SharedCache {
  private gen = 0;
  private entries = new Map<string, Entry>();
  hits = 0;
  stale = 0;
  misses = 0;
  readonly enabled = process.env.REPORT_CACHE !== "off";

  /** maxStaleMs: older than this, a request waits for the new result instead. */
  constructor(
    private maxEntries = 300,
    private maxStaleMs = 300_000,
  ) {}

  /** The data changed (a rollup refresh). drop: also forget the results (a new definition). */
  invalidate(drop = false) {
    this.gen++;
    if (drop) this.entries.clear();
  }

  get size() {
    return this.entries.size;
  }

  async get(key: string, compute: () => Promise<unknown>): Promise<{ body: string; cache: "hit" | "stale" | "miss" }> {
    if (!this.enabled) {
      this.misses++;
      return { body: JSON.stringify(await compute()), cache: "miss" };
    }
    let e = this.entries.get(key);
    if (e) {
      this.entries.delete(key);
      this.entries.set(key, e);
    } // most recently used last
    if (e?.body != null && e.gen === this.gen) {
      this.hits++;
      return { body: e.body, cache: "hit" };
    }
    if (e?.body != null && Date.now() - e.at < this.maxStaleMs) {
      // Not awaited: this viewer gets the previous result now. refresh() handles a failure itself.
      if (!e.pending) void this.refresh(key, e, compute);
      this.stale++;
      return { body: e.body, cache: "stale" };
    }
    if (!e) {
      e = { gen: this.gen, at: Date.now(), body: null, pending: null };
      this.entries.set(key, e);
      while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    }
    this.misses++;
    return { body: await (e.pending ?? this.refresh(key, e, compute)), cache: "miss" };
  }

  private refresh(key: string, e: Entry, compute: () => Promise<unknown>): Promise<string> {
    const gen = this.gen;
    const p = compute().then((v) => JSON.stringify(v));
    e.pending = p;
    p.then(
      (body) => {
        e.body = body;
        e.gen = gen;
        e.at = Date.now();
      },
      () => {
        if (e.body == null && this.entries.get(key) === e) this.entries.delete(key);
      },
    ).finally(() => {
      if (e.pending === p) e.pending = null;
    });
    return p;
  }
}
