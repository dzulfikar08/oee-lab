// Walking routes along the drawn walkways. The walkways become a graph: every vertex is a
// node, and crossings and T-junctions (an end that touches another walkway) split segments,
// so walkways connect where they meet on the floor. Shortest path by Dijkstra.
import type { Pt, Walkway } from "./types";

type Edge = { a: number; b: number; len: number };
export type Graph = { nodes: Pt[]; edges: Edge[]; adj: { to: number; len: number }[][] };

const EPS = 1e-6;
const dist = (p: Pt, q: Pt) => Math.hypot(p[0] - q[0], p[1] - q[1]);

// Point on segment ab closest to p, and its parameter t in [0, 1].
function project(p: Pt, a: Pt, b: Pt) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 < EPS ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  const q: Pt = [a[0] + t * dx, a[1] + t * dy];
  return { t, q, d: dist(p, q) };
}

function intersect(a: Pt, b: Pt, c: Pt, d: Pt): [number, number] | null {
  const r = [b[0] - a[0], b[1] - a[1]],
    s = [d[0] - c[0], d[1] - c[1]];
  const den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < EPS) return null;
  const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den;
  const u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
  return t >= -EPS && t <= 1 + EPS && u >= -EPS && u <= 1 + EPS ? [t, u] : null;
}

export function buildGraph(walkways: Walkway[]): Graph {
  const segs: { a: Pt; b: Pt; width: number; cuts: number[] }[] = [];
  for (const w of walkways) for (let i = 1; i < w.points.length; i++) segs.push({ a: w.points[i - 1], b: w.points[i], width: w.width, cuts: [0, 1] });
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const s = segs[i],
        o = segs[j];
      const x = intersect(s.a, s.b, o.a, o.b);
      if (x) {
        s.cuts.push(x[0]);
        o.cuts.push(x[1]);
        continue;
      }
      // An end that stops inside the other walkway's width still joins it.
      const tol = Math.max(s.width, o.width) / 2 + 0.3;
      for (const [p, self, other, flip] of [
        [s.a, s, o, 0],
        [s.b, s, o, 1],
        [o.a, o, s, 0],
        [o.b, o, s, 1],
      ] as const) {
        const pr = project(p, other.a, other.b);
        if (pr.d <= tol) {
          other.cuts.push(pr.t);
          self.cuts.push(flip);
        }
      }
    }
  }
  const nodes: Pt[] = [];
  const index = new Map<string, number>();
  const node = (p: Pt) => {
    const k = `${Math.round(p[0] * 4)},${Math.round(p[1] * 4)}`; // 25 cm buckets merge near-equal points
    let n = index.get(k);
    if (n === undefined) {
      n = nodes.length;
      nodes.push(p);
      index.set(k, n);
    }
    return n;
  };
  const edges: Edge[] = [];
  for (const s of segs) {
    const ts = [...new Set(s.cuts.map((t) => Math.round(t * 1e4) / 1e4))].sort((x, y) => x - y);
    let prev = node(s.a);
    for (const t of ts.slice(1)) {
      const p: Pt = [s.a[0] + t * (s.b[0] - s.a[0]), s.a[1] + t * (s.b[1] - s.a[1])];
      const n = node(p);
      if (n !== prev) edges.push({ a: prev, b: n, len: dist(nodes[prev], nodes[n]) });
      prev = n;
    }
  }
  // Joins found by tolerance can leave an end a little off the walkway it meets: link it.
  for (const s of segs)
    for (const p of [s.a, s.b]) {
      const n = node(p);
      for (let m = 0; m < nodes.length; m++)
        if (m !== n && dist(nodes[m], p) <= s.width / 2 + 0.3 && !edges.some((e) => (e.a === n && e.b === m) || (e.a === m && e.b === n))) edges.push({ a: n, b: m, len: dist(nodes[m], p) });
    }
  const adj = nodes.map(() => [] as { to: number; len: number }[]);
  for (const e of edges) {
    adj[e.a].push({ to: e.b, len: e.len });
    adj[e.b].push({ to: e.a, len: e.len });
  }
  return { nodes, edges, adj };
}

// Nearest point on the walkway network to p.
function attach(g: Graph, p: Pt) {
  let best: { e: Edge; q: Pt; d: number } | null = null;
  for (const e of g.edges) {
    const pr = project(p, g.nodes[e.a], g.nodes[e.b]);
    if (!best || pr.d < best.d) best = { e, q: pr.q, d: pr.d };
  }
  return best;
}

// Route from p to q along walkways: [p, entry, ...nodes, exit, q] and its length in metres.
export function route(g: Graph, p: Pt, q: Pt): { points: Pt[]; length: number } | null {
  const s = attach(g, p),
    t = attach(g, q);
  if (!s || !t) return null;
  const S = g.nodes.length,
    T = S + 1;
  const extra = new Map<number, { to: number; len: number }[]>();
  const link = (from: number, to: number, len: number) => {
    if (!extra.has(from)) extra.set(from, []);
    extra.get(from)!.push({ to, len });
  };
  for (const [v, at] of [
    [S, s],
    [T, t],
  ] as const) {
    link(v, at.e.a, dist(at.q, g.nodes[at.e.a]));
    link(at.e.a, v, dist(at.q, g.nodes[at.e.a]));
    link(v, at.e.b, dist(at.q, g.nodes[at.e.b]));
    link(at.e.b, v, dist(at.q, g.nodes[at.e.b]));
  }
  if (s.e === t.e) {
    link(S, T, dist(s.q, t.q));
  }
  const pos = (i: number): Pt => (i === S ? s.q : i === T ? t.q : g.nodes[i]);
  const best = new Map<number, number>([[S, 0]]);
  const prev = new Map<number, number>();
  const open = new Set<number>([S]);
  while (open.size) {
    let u = -1,
      du = Infinity;
    for (const v of open) {
      const d = best.get(v)!;
      if (d < du) {
        du = d;
        u = v;
      }
    }
    open.delete(u);
    if (u === T) break;
    for (const { to, len } of [...(g.adj[u] ?? []), ...(extra.get(u) ?? [])]) {
      const nd = du + len;
      if (nd < (best.get(to) ?? Infinity)) {
        best.set(to, nd);
        prev.set(to, u);
        open.add(to);
      }
    }
  }
  if (!best.has(T)) return null;
  const path: Pt[] = [];
  for (let v: number | undefined = T; v !== undefined; v = prev.get(v)) path.unshift(pos(v));
  const points: Pt[] = [p, ...path, q];
  return { points, length: best.get(T)! + s.d + t.d };
}

export const walkTime = (m: number) => {
  const s = m / 1.2; // a brisk walk on a factory floor
  return s < 60 ? "under a minute" : `about ${Math.round(s / 60)} min`;
};
