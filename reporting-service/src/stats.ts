// In-process counters for /api/ingest/stats.
export class Ring {
  private a: number[] = [];
  constructor(private size = 2000) {}
  push(v: number) {
    this.a.push(v);
    if (this.a.length > this.size) this.a.shift();
  }
  pct(p: number): number | null {
    if (!this.a.length) return null;
    const s = [...this.a].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  }
  get n() { return this.a.length; }
}

export const stats = {
  received: 0,
  states: 0,
  counts: 0,
  powers: 0,
  reasons: 0,
  duplicates: 0,
  deadLettered: 0,
  batches: 0,
  dbErrors: 0,
  lastBatchMs: 0,
  edgeToCommitMs: new Ring(),   // machine timestamp -> committed in the database
  edgeToLiveMs: new Ring(),     // machine timestamp -> shown on the live board (livepath.ts)
  rollups: 0,                   // refreshes of the hourly rollups (rollup.ts)
  rollupMs: new Ring(500),      // how long each took
  dlqByReason: {} as Record<string, number>,
};
