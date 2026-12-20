// Floor layout designer. Place machines where they stand, draw the walkways people use,
// outline halls and mark start points. Saved as a new layout revision.
//
// Mouse: drag to move, drag empty floor to pan, wheel to zoom.
// Keys: V select, W walkway, Z zone, P point; arrows nudge 0.5 m (Shift: 5 m); R turns a
// machine; Delete removes; Enter finishes a walkway; Escape cancels; Ctrl+Z / Ctrl+Shift+Z.
import { batch, createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import { createMutation, useQueryClient } from "@tanstack/solid-query";
import { api } from "../api";
import { useMeta, useLabels } from "../lib";
import { Zones, Walkways, Pois, pts } from "../layout/Plan";
import { box, type LayoutDoc, type PlacedMachine, type Pt } from "../layout/types";
import { buildGraph } from "../layout/route";
import { useLayout } from "./FloorMap";
import { Status, areaName } from "../ui/Status";

type Tool = "select" | "walkway" | "zone" | "poi";
type Sel = { kind: "machine"; id: number } | { kind: "walkway" | "zone" | "poi"; id: string } | null;
type Placing = { ids: number[] } | null;

const GRID = 0.5;
const snap = (v: number) => Math.round(v / GRID) * GRID;
const FOOTPRINT: Record<string, [number, number]> = { moulding: [4, 2.5], smt: [5, 1.6], assembly: [2.6, 2], test: [2, 1.6], packing: [3, 2] };
const uid = (p: string) => `${p}-${Math.random().toString(36).slice(2, 8)}`;
// JSON copy: query data and stores are proxies, which structuredClone refuses.
const clone = (d: LayoutDoc): LayoutDoc => JSON.parse(JSON.stringify(unwrap(d)));

export default function LayoutEditor() {
  const layout = useLayout();
  const meta = useMeta();
  const labels = useLabels();
  const qc = useQueryClient();

  const [doc, setDoc] = createStore<LayoutDoc>({ width: 150, height: 90, machines: [], walkways: [], zones: [], pois: [] });
  const [base, setBase] = createSignal<number | null>(null);
  const [dirty, setDirty] = createSignal(false);
  const [tool, setTool] = createSignal<Tool>("select");
  const [sel, setSel] = createSignal<Sel>(null);
  const [placing, setPlacing] = createSignal<Placing>(null);
  const [draft, setDraft] = createSignal<Pt[]>([]); // walkway being drawn
  const [cursor, setCursor] = createSignal<Pt | null>(null);
  const [zoneDrag, setZoneDrag] = createSignal<{ a: Pt; b: Pt } | null>(null);
  const [note, setNote] = createSignal("");
  const [msg, setMsg] = createSignal<string | null>(null);
  const undo: LayoutDoc[] = [];
  const redo: LayoutDoc[] = [];
  const [histLen, setHistLen] = createSignal({ u: 0, r: 0 });

  // Load the saved layout, unless the user has unsaved work.
  createEffect(() => {
    const row = layout.data;
    if (!row || dirty()) return;
    if (base() === row.revision) return;
    setDoc(reconcile(clone(row.doc)));
    setBase(row.revision);
    undo.length = 0;
    redo.length = 0;
    setHistLen({ u: 0, r: 0 });
  });

  // Every change goes through here so it can be undone.
  const snapshot = () => {
    undo.push(clone(doc));
    if (undo.length > 100) undo.shift();
    redo.length = 0;
    setHistLen({ u: undo.length, r: 0 });
    setDirty(true);
  };
  const change = (fn: (d: LayoutDoc) => void) => {
    snapshot();
    setDoc(produce(fn));
  };
  const doUndo = () => {
    const d = undo.pop();
    if (!d) return;
    redo.push(clone(doc));
    setDoc(reconcile(d));
    setHistLen({ u: undo.length, r: redo.length });
    setDirty(true);
  };
  const doRedo = () => {
    const d = redo.pop();
    if (!d) return;
    undo.push(clone(doc));
    setDoc(reconcile(d));
    setHistLen({ u: undo.length, r: redo.length });
    setDirty(true);
  };

  // ---------- view: pan and zoom through the viewBox
  let svg: SVGSVGElement | undefined;
  const [view, setView] = createSignal({ x: -2, y: -2, w: 154, h: 94 });
  const fit = () => setView({ x: -2, y: -2, w: doc.width + 4, h: doc.height + 4 });
  createEffect(() => {
    if (base() !== null) fit();
  });
  const toWorld = (e: { clientX: number; clientY: number }): Pt => {
    const pt = svg!.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const p = pt.matrixTransform(svg!.getScreenCTM()!.inverse());
    return [p.x, p.y];
  };
  const zoomAt = (f: number, at?: Pt) => {
    const v = view();
    const [cx, cy] = at ?? [v.x + v.w / 2, v.y + v.h / 2];
    const w = Math.min(Math.max(v.w * f, 10), doc.width * 3);
    const h = (v.h * w) / v.w;
    setView({ x: cx - ((cx - v.x) * w) / v.w, y: cy - ((cy - v.y) * h) / v.h, w, h });
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    zoomAt(e.deltaY > 0 ? 1.15 : 1 / 1.15, toWorld(e));
  };

  // ---------- snapping for walkways: to existing walkway corners, else to the grid, straight by default
  const corners = createMemo(() => doc.walkways.flatMap((w) => w.points));
  const walkPoint = (p: Pt, free: boolean): Pt => {
    const near = corners().find((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 1.2);
    if (near) return [near[0], near[1]];
    let q: Pt = [snap(p[0]), snap(p[1])];
    const last = draft()[draft().length - 1];
    if (last && !free) q = Math.abs(q[0] - last[0]) >= Math.abs(q[1] - last[1]) ? [q[0], last[1]] : [last[0], q[1]];
    return q;
  };

  // ---------- pointer handling
  type Drag =
    | { kind: "pan"; start: Pt; view: { x: number; y: number; w: number; h: number }; moved: boolean }
    | { kind: "machine"; id: number; off: Pt; started: boolean }
    | { kind: "zone"; id: string; off: Pt; started: boolean }
    | { kind: "poi"; id: string; off: Pt; started: boolean }
    | { kind: "vertex"; id: string; i: number; started: boolean };
  let drag: Drag | null = null;

  const beginMove = (kind: "machine" | "zone" | "poi", id: number | string, e: PointerEvent) => {
    if (tool() !== "select" || placing()) return;
    e.stopPropagation();
    const p = toWorld(e);
    if (kind === "machine") {
      setSel({ kind, id: id as number });
      const m = doc.machines.find((x) => x.machine_id === id)!;
      drag = { kind, id: id as number, off: [p[0] - m.x, p[1] - m.y], started: false };
    } else if (kind === "zone") {
      setSel({ kind, id: id as string });
      const z = doc.zones.find((x) => x.id === id)!;
      drag = { kind, id: id as string, off: [p[0] - z.x, p[1] - z.y], started: false };
    } else {
      setSel({ kind, id: id as string });
      const q = doc.pois.find((x) => x.id === id)!;
      drag = { kind, id: id as string, off: [p[0] - q.x, p[1] - q.y], started: false };
    }
    svg!.setPointerCapture(e.pointerId);
  };

  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.button !== 1) return;
    const p = toWorld(e);
    const pl = placing();
    if (pl) {
      placeAt(pl.ids, p);
      return;
    }
    if (tool() === "walkway") {
      const q = walkPoint(p, e.altKey);
      const d = draft();
      if (d.length && q[0] === d[d.length - 1][0] && q[1] === d[d.length - 1][1]) {
        finishWalkway();
        return;
      }
      setDraft([...d, q]);
      return;
    }
    if (tool() === "zone") {
      const a: Pt = [snap(p[0]), snap(p[1])];
      setZoneDrag({ a, b: a });
      svg!.setPointerCapture(e.pointerId);
      return;
    }
    if (tool() === "poi") {
      const id = uid("poi");
      change((d) => {
        d.pois.push({ id, label: "New point", x: snap(p[0]), y: snap(p[1]) });
      });
      setSel({ kind: "poi", id });
      setTool("select");
      return;
    }
    drag = { kind: "pan", start: [e.clientX, e.clientY], view: view(), moved: false };
    svg!.setPointerCapture(e.pointerId);
  };

  const onMove = (e: PointerEvent) => {
    const p = toWorld(e);
    setCursor(p);
    const z = zoneDrag();
    if (z) {
      setZoneDrag({ a: z.a, b: [snap(p[0]), snap(p[1])] });
      return;
    }
    if (!drag) return;
    if (drag.kind === "pan") {
      const r = svg!.getBoundingClientRect();
      const k = drag.view.w / r.width;
      const dx = (e.clientX - drag.start[0]) * k,
        dy = (e.clientY - drag.start[1]) * k;
      if (Math.abs(dx) + Math.abs(dy) > 0.3) drag.moved = true;
      setView({ ...drag.view, x: drag.view.x - dx, y: drag.view.y - dy });
      return;
    }
    if (!drag.started) {
      snapshot();
      drag.started = true;
    }
    const d = drag;
    if (d.kind === "machine")
      setDoc(
        "machines",
        (m) => m.machine_id === d.id,
        produce((m) => {
          m.x = snap(p[0] - d.off[0]);
          m.y = snap(p[1] - d.off[1]);
        }),
      );
    if (d.kind === "zone")
      setDoc(
        "zones",
        (z) => z.id === d.id,
        produce((z) => {
          z.x = snap(p[0] - d.off[0]);
          z.y = snap(p[1] - d.off[1]);
        }),
      );
    if (d.kind === "poi")
      setDoc(
        "pois",
        (q) => q.id === d.id,
        produce((q) => {
          q.x = snap(p[0] - d.off[0]);
          q.y = snap(p[1] - d.off[1]);
        }),
      );
    if (d.kind === "vertex") setDoc("walkways", (w) => w.id === d.id, "points", d.i, [snap(p[0]), snap(p[1])] as Pt);
  };

  const onUp = () => {
    const z = zoneDrag();
    if (z) {
      setZoneDrag(null);
      const x = Math.min(z.a[0], z.b[0]),
        y = Math.min(z.a[1], z.b[1]),
        w = Math.abs(z.a[0] - z.b[0]),
        h = Math.abs(z.a[1] - z.b[1]);
      if (w >= 1 && h >= 1) {
        const id = uid("zone");
        change((d) => {
          d.zones.push({ id, label: "New hall", x, y, w, h });
        });
        setSel({ kind: "zone", id });
        setTool("select");
        queueMicrotask(() => document.getElementById("insp-label")?.focus());
      }
      return;
    }
    if (drag?.kind === "pan" && !drag.moved) setSel(null);
    drag = null;
  };

  const finishWalkway = () => {
    const d = draft();
    if (d.length >= 2) {
      const id = uid("walk");
      change((x) => {
        x.walkways.push({ id, points: d, width: 2 });
      });
      setSel({ kind: "walkway", id });
    }
    setDraft([]);
  };

  // ---------- placing machines from the list
  const placedIds = createMemo(() => new Set(doc.machines.map((m) => m.machine_id)));
  const unplaced = createMemo(() => (meta.data?.machines ?? []).filter((m) => !placedIds().has(m.id)));
  const unplacedLines = createMemo(() => {
    const g = new Map<string, typeof meta.data extends undefined ? never : NonNullable<typeof meta.data>["machines"]>();
    for (const m of unplaced()) {
      const k = `${m.area}/${m.line}`;
      if (!g.has(k)) g.set(k, []);
      g.get(k)!.push(m);
    }
    return [...g.entries()];
  });
  const footprint = (id: number) => FOOTPRINT[labels().machine.get(id)?.area ?? ""] ?? [3, 2];
  const placeAt = (ids: number[], p: Pt) => {
    change((d) => {
      let x = snap(p[0]);
      for (const id of ids) {
        const [w, h] = footprint(id);
        d.machines.push({ machine_id: id, x, y: snap(p[1] - h / 2), w, h, rot: 0 });
        x = snap(x + w + 1.5);
      }
    });
    if (ids.length === 1) setSel({ kind: "machine", id: ids[0] });
    setPlacing(null);
  };

  // ---------- keyboard
  const removeSelected = () => {
    const s = sel();
    if (!s) return;
    change((d) => {
      if (s.kind === "machine") d.machines = d.machines.filter((m) => m.machine_id !== s.id);
      if (s.kind === "walkway") d.walkways = d.walkways.filter((w) => w.id !== s.id);
      if (s.kind === "zone") d.zones = d.zones.filter((z) => z.id !== s.id);
      if (s.kind === "poi") d.pois = d.pois.filter((q) => q.id !== s.id);
    });
    setSel(null);
  };
  const nudge = (dx: number, dy: number) => {
    const s = sel();
    if (!s) return;
    change((d) => {
      const move = (o: { x: number; y: number }) => {
        o.x = snap(o.x + dx);
        o.y = snap(o.y + dy);
      };
      if (s.kind === "machine") move(d.machines.find((m) => m.machine_id === s.id)!);
      if (s.kind === "zone") move(d.zones.find((z) => z.id === s.id)!);
      if (s.kind === "poi") move(d.pois.find((q) => q.id === s.id)!);
      if (s.kind === "walkway") {
        const w = d.walkways.find((x) => x.id === s.id)!;
        w.points = w.points.map(([x, y]) => [snap(x + dx), snap(y + dy)]);
      }
    });
  };
  const rotate = () => {
    const s = sel();
    if (s?.kind === "machine")
      change((d) => {
        const m = d.machines.find((x) => x.machine_id === s.id)!;
        m.rot = m.rot === 90 ? 0 : 90;
      });
  };
  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest("input, textarea, [role=listbox], [role=dialog]")) return;
    const k = e.key;
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === "z") {
      e.preventDefault();
      e.shiftKey ? doRedo() : doUndo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === "y") {
      e.preventDefault();
      doRedo();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (k === "Escape") {
      batch(() => {
        setDraft([]);
        setPlacing(null);
        setZoneDrag(null);
        setSel(null);
        setTool("select");
      });
      return;
    }
    if (k === "Enter" && draft().length) {
      finishWalkway();
      return;
    }
    if (k === "Delete" || k === "Backspace") {
      e.preventDefault();
      removeSelected();
      return;
    }
    const step = e.shiftKey ? 5 : GRID;
    const arrows: Record<string, Pt> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (arrows[k] && sel()) {
      e.preventDefault();
      nudge(...arrows[k]);
      return;
    }
    const tools: Record<string, Tool> = { v: "select", w: "walkway", z: "zone", p: "poi" };
    if (tools[k.toLowerCase()]) {
      setTool(tools[k.toLowerCase()]);
      setDraft([]);
      return;
    }
    if (k.toLowerCase() === "r") rotate();
  };
  const beforeUnload = (e: BeforeUnloadEvent) => {
    if (dirty()) e.preventDefault();
  };
  onMount(() => {
    window.addEventListener("keydown", onKey);
    window.addEventListener("beforeunload", beforeUnload);
  });
  onCleanup(() => {
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("beforeunload", beforeUnload);
  });

  // ---------- connectivity check: every machine should be reachable from a start point
  const unreachable = createMemo(() => {
    const g = buildGraph(doc.walkways);
    if (!g.nodes.length || !doc.pois.length) return null;
    const seen = new Set<number>();
    const nearestNode = (p: Pt) => g.nodes.reduce((b, n, i) => (Math.hypot(n[0] - p[0], n[1] - p[1]) < Math.hypot(g.nodes[b][0] - p[0], g.nodes[b][1] - p[1]) ? i : b), 0);
    const stack = doc.pois.map((q) => nearestNode([q.x, q.y]));
    while (stack.length) {
      const u = stack.pop()!;
      if (seen.has(u)) continue;
      seen.add(u);
      for (const { to } of g.adj[u]) stack.push(to);
    }
    return g.nodes.length - seen.size;
  });

  // ---------- save
  const save = createMutation(() => ({
    mutationFn: () => api.saveLayout({ doc: clone(doc), note: note().trim() || "Layout edited", base: base() ?? 0 }),
    onSuccess: (r) => {
      batch(() => {
        setBase(r.revision);
        setDirty(false);
        setNote("");
        setMsg(`Saved as revision ${r.revision}. Floor screens show it now.`);
      });
      qc.setQueryData(["layout"], { revision: r.revision, doc: clone(doc), note: note(), created_by: "dashboard", created_at: new Date().toISOString() });
    },
  }));
  const discard = () => {
    setDirty(false);
    setBase(null);
    undo.length = 0;
    redo.length = 0;
    setHistLen({ u: 0, r: 0 });
    void layout.refetch();
  }; // a failed refetch shows as the query's error

  // ---------- inspector helpers
  const selMachine = () => {
    const s = sel();
    return s?.kind === "machine" ? doc.machines.find((m) => m.machine_id === s.id) : undefined;
  };
  const selWalk = () => {
    const s = sel();
    return s?.kind === "walkway" ? doc.walkways.find((w) => w.id === s.id) : undefined;
  };
  const selZone = () => {
    const s = sel();
    return s?.kind === "zone" ? doc.zones.find((z) => z.id === s.id) : undefined;
  };
  const selPoi = () => {
    const s = sel();
    return s?.kind === "poi" ? doc.pois.find((q) => q.id === s.id) : undefined;
  };
  const numField = (label: string, value: number, set: (v: number) => void, step = GRID, min = -10) => (
    <label class="num">
      <span>{label}</span>
      <input
        type="number"
        step={step}
        min={min}
        value={value}
        onChange={(e) => {
          const v = Number(e.currentTarget.value);
          if (Number.isFinite(v)) set(v);
        }}
      />
    </label>
  );
  const editMachine = (fn: (m: PlacedMachine) => void) => {
    const s = sel();
    if (s?.kind === "machine") change((d) => fn(d.machines.find((m) => m.machine_id === s.id)!));
  };

  const TOOLS: { t: Tool; label: string; key: string; hint: string }[] = [
    { t: "select", label: "Select", key: "V", hint: "Drag machines, halls and points. Drag empty floor to pan." },
    {
      t: "walkway",
      label: "Walkway",
      key: "W",
      hint: "Click to add corners, click the last corner again or press Enter to finish. Straight lines; hold Alt for any angle. Corners snap to other walkways.",
    },
    { t: "zone", label: "Hall", key: "Z", hint: "Drag a rectangle for a hall or area." },
    { t: "poi", label: "Start point", key: "P", hint: "Click where people start from: maintenance, an entrance, spare parts." },
  ];
  const cursorMode = () => (placing() ? "placing" : tool());

  return (
    <Show when={layout.data && meta.data} fallback={<Status q={[layout, meta]} what="the layout" />}>
      <section class="editor">
        <div class="editor-bar">
          <div class="seg-control" role="radiogroup" aria-label="Tool">
            <For each={TOOLS}>
              {(x) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={tool() === x.t}
                  classList={{ on: tool() === x.t }}
                  onClick={() => {
                    setTool(x.t);
                    setDraft([]);
                    setPlacing(null);
                  }}
                  title={`${x.label} (${x.key})`}
                >
                  {x.label} <kbd>{x.key}</kbd>
                </button>
              )}
            </For>
          </div>
          <div class="bar-group">
            <button type="button" class="ghost" onClick={doUndo} disabled={!histLen().u} title="Undo (Ctrl+Z)">
              Undo
            </button>
            <button type="button" class="ghost" onClick={doRedo} disabled={!histLen().r} title="Redo (Ctrl+Shift+Z)">
              Redo
            </button>
            <button type="button" class="ghost" onClick={() => zoomAt(1 / 1.3)} aria-label="Zoom in">
              +
            </button>
            <button type="button" class="ghost" onClick={() => zoomAt(1.3)} aria-label="Zoom out">
              −
            </button>
            <button type="button" class="ghost" onClick={fit}>
              Fit
            </button>
          </div>
          <div class="bar-group save">
            <input type="text" value={note()} onInput={(e) => setNote(e.currentTarget.value)} placeholder="What changed (kept in the history)" maxLength={300} aria-label="Change note" />
            <button type="button" class="ghost" onClick={discard} disabled={!dirty()}>
              Discard
            </button>
            <button
              type="button"
              class="primary"
              onClick={() => {
                setMsg(null);
                save.mutate();
              }}
              disabled={!dirty() || save.isPending}
            >
              {save.isPending ? "Saving…" : "Save layout"}
            </button>
          </div>
        </div>
        <p class="editor-hint" aria-live="polite">
          {placing()
            ? `Click on the floor to place ${placing()!.ids.length === 1 ? labels().machine.get(placing()!.ids[0])?.code : `${placing()!.ids.length} machines in a row`}. Escape cancels.`
            : TOOLS.find((x) => x.t === tool())!.hint}
          <Show when={save.isError}>
            <span class="error"> {(save.error as Error).message}</span>
          </Show>
          <Show when={msg()}>
            <span class="ok"> {msg()}</span>
          </Show>
        </p>

        <div class="editor-main">
          <div class={`canvas mode-${cursorMode()}`}>
            <svg
              ref={svg}
              class="plan editing"
              viewBox={`${view().x} ${view().y} ${view().w} ${view().h}`}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onWheel={onWheel}
              onDblClick={() => tool() === "walkway" && finishWalkway()}
              role="application"
              aria-label="Floor layout editor"
            >
              <defs>
                {/* Snap grid: shows where things land when dragged (0.5 m, a line every 5 m). Editor only. */}
                <pattern id="grid5" width="5" height="5" patternUnits="userSpaceOnUse">
                  <path d="M5 0H0V5" fill="none" stroke="#2a3237" stroke-width=".08" />
                </pattern>
              </defs>
              <rect class="building" x={0} y={0} width={doc.width} height={doc.height} />
              <rect x={0} y={0} width={doc.width} height={doc.height} fill="url(#grid5)" pointer-events="none" />
              <Zones doc={doc} selected={sel()?.kind === "zone" ? (sel() as any).id : null} onPick={(id, e) => beginMove("zone", id, e)} />
              <Walkways
                doc={doc}
                selected={sel()?.kind === "walkway" ? (sel() as any).id : null}
                onPick={(id, e) => {
                  if (tool() !== "select" || placing()) return;
                  e.stopPropagation();
                  setSel({ kind: "walkway", id });
                }}
              />
              <For each={doc.machines}>
                {(m) => {
                  const b = () => box(m);
                  const code = () => labels().machine.get(m.machine_id)?.code ?? "";
                  return (
                    <g class="mach" classList={{ sel: sel()?.kind === "machine" && (sel() as any).id === m.machine_id }} onPointerDown={(e) => beginMove("machine", m.machine_id, e)}>
                      <rect x={b().x} y={b().y} width={b().w} height={b().h} rx={0.3} />
                      <text x={b().x + b().w / 2} y={b().y + b().h / 2 + 0.45} font-size={String(Math.min(1.2, b().w / 3.6))}>
                        {code().replace("-", "")}
                      </text>
                    </g>
                  );
                }}
              </For>
              <Pois doc={doc} selected={sel()?.kind === "poi" ? (sel() as any).id : null} onPick={(id, e) => beginMove("poi", id, e)} />

              {/* Corner handles of the selected walkway */}
              <Show when={selWalk()}>
                {(w) => (
                  <For each={w().points}>
                    {(p, i) => (
                      <circle
                        class="handle"
                        cx={p[0]}
                        cy={p[1]}
                        r={0.7}
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          drag = { kind: "vertex", id: w().id, i: i(), started: false };
                          svg!.setPointerCapture(e.pointerId);
                        }}
                      />
                    )}
                  </For>
                )}
              </Show>
              {/* Walkway being drawn */}
              <Show when={draft().length}>
                <polyline class="walkway draft" stroke-width={2} points={pts([...draft(), ...(cursor() ? [walkPoint(cursor()!, false)] : [])])} />
              </Show>
              <Show when={zoneDrag()}>
                {(z) => <rect class="zone-draft" x={Math.min(z().a[0], z().b[0])} y={Math.min(z().a[1], z().b[1])} width={Math.abs(z().a[0] - z().b[0])} height={Math.abs(z().a[1] - z().b[1])} />}
              </Show>
            </svg>
            <Show when={cursor()}>
              {(c) => (
                <div class="coords" aria-hidden="true">
                  {c()[0].toFixed(1)} m, {c()[1].toFixed(1)} m
                </div>
              )}
            </Show>
          </div>

          <aside class="inspector" aria-label="Properties">
            <Show when={selMachine()}>
              {(m) => (
                <div class="insp">
                  <h2>{labels().machine.get(m().machine_id)?.code}</h2>
                  <p class="hint">{labels().machine.get(m().machine_id)?.name}</p>
                  <div class="num-grid">
                    {numField("X (m)", m().x, (v) =>
                      editMachine((x) => {
                        x.x = snap(v);
                      }),
                    )}
                    {numField("Y (m)", m().y, (v) =>
                      editMachine((x) => {
                        x.y = snap(v);
                      }),
                    )}
                    {numField(
                      "Width (m)",
                      m().w,
                      (v) =>
                        editMachine((x) => {
                          x.w = Math.max(0.5, snap(v));
                        }),
                      GRID,
                      0.5,
                    )}
                    {numField(
                      "Depth (m)",
                      m().h,
                      (v) =>
                        editMachine((x) => {
                          x.h = Math.max(0.5, snap(v));
                        }),
                      GRID,
                      0.5,
                    )}
                  </div>
                  <div class="insp-actions">
                    <button type="button" class="ghost" onClick={rotate}>
                      Turn 90° <kbd>R</kbd>
                    </button>
                    <button type="button" class="ghost danger" onClick={removeSelected}>
                      Take off the map
                    </button>
                  </div>
                </div>
              )}
            </Show>
            <Show when={selWalk()}>
              {(w) => (
                <div class="insp">
                  <h2>Walkway</h2>
                  <p class="hint">
                    {w().points.length} corners,{" "}
                    {Math.round(
                      w()
                        .points.slice(1)
                        .reduce((a, p, i) => a + Math.hypot(p[0] - w().points[i][0], p[1] - w().points[i][1]), 0),
                    )}{" "}
                    m long. Drag a corner to move it.
                  </p>
                  <div class="num-grid">
                    {numField(
                      "Width (m)",
                      w().width,
                      (v) =>
                        change((d) => {
                          d.walkways.find((x) => x.id === w().id)!.width = Math.min(10, Math.max(0.5, v));
                        }),
                      GRID,
                      0.5,
                    )}
                  </div>
                  <div class="insp-actions">
                    <button type="button" class="ghost danger" onClick={removeSelected}>
                      Delete walkway
                    </button>
                  </div>
                </div>
              )}
            </Show>
            <Show when={selZone()}>
              {(z) => (
                <div class="insp">
                  <h2>Hall</h2>
                  <label class="field">
                    <span class="field-label">Name</span>
                    <input
                      id="insp-label"
                      type="text"
                      value={z().label}
                      maxLength={60}
                      onChange={(e) => {
                        const v = e.currentTarget.value.trim();
                        if (v)
                          change((d) => {
                            d.zones.find((x) => x.id === z().id)!.label = v;
                          });
                      }}
                    />
                  </label>
                  <div class="num-grid">
                    {numField("X (m)", z().x, (v) =>
                      change((d) => {
                        d.zones.find((x) => x.id === z().id)!.x = snap(v);
                      }),
                    )}
                    {numField("Y (m)", z().y, (v) =>
                      change((d) => {
                        d.zones.find((x) => x.id === z().id)!.y = snap(v);
                      }),
                    )}
                    {numField(
                      "Width (m)",
                      z().w,
                      (v) =>
                        change((d) => {
                          d.zones.find((x) => x.id === z().id)!.w = Math.max(1, snap(v));
                        }),
                      GRID,
                      1,
                    )}
                    {numField(
                      "Depth (m)",
                      z().h,
                      (v) =>
                        change((d) => {
                          d.zones.find((x) => x.id === z().id)!.h = Math.max(1, snap(v));
                        }),
                      GRID,
                      1,
                    )}
                  </div>
                  <div class="insp-actions">
                    <button type="button" class="ghost danger" onClick={removeSelected}>
                      Delete hall
                    </button>
                  </div>
                </div>
              )}
            </Show>
            <Show when={selPoi()}>
              {(q) => (
                <div class="insp">
                  <h2>Start point</h2>
                  <label class="field">
                    <span class="field-label">Name</span>
                    <input
                      id="insp-label"
                      type="text"
                      value={q().label}
                      maxLength={60}
                      onChange={(e) => {
                        const v = e.currentTarget.value.trim();
                        if (v)
                          change((d) => {
                            d.pois.find((x) => x.id === q().id)!.label = v;
                          });
                      }}
                    />
                  </label>
                  <p class="hint">Routes on the live map start here. Put it on or next to a walkway.</p>
                  <div class="insp-actions">
                    <button type="button" class="ghost danger" onClick={removeSelected}>
                      Delete point
                    </button>
                  </div>
                </div>
              )}
            </Show>
            <Show when={!sel()}>
              <div class="insp">
                <h2>Building</h2>
                <div class="num-grid">
                  {numField(
                    "Width (m)",
                    doc.width,
                    (v) =>
                      change((d) => {
                        d.width = Math.min(1000, Math.max(10, snap(v)));
                      }),
                    1,
                    10,
                  )}
                  {numField(
                    "Depth (m)",
                    doc.height,
                    (v) =>
                      change((d) => {
                        d.height = Math.min(1000, Math.max(10, snap(v)));
                      }),
                    1,
                    10,
                  )}
                </div>
                <p class="hint">
                  {doc.machines.length} machines placed, {doc.walkways.length} walkways, {doc.zones.length} halls, {doc.pois.length} start points.
                  <Show when={unreachable()}> {unreachable()} walkway corners are not connected to any start point.</Show>
                </p>
                <p class="hint">
                  Revision {base()}
                  {dirty() ? ", with unsaved changes" : ""}.
                </p>
              </div>
            </Show>

            <div class="palette">
              <h2>
                Not on the map <span class="count">{unplaced().length}</span>
              </h2>
              <Show when={unplaced().length} fallback={<p class="hint">Every machine is placed.</p>}>
                <For each={unplacedLines()}>
                  {([key, ms]) => (
                    <div class="pal-line">
                      <div class="pal-head">
                        <span>
                          {areaName(key.split("/")[0])} line {key.split("-l")[1]}
                        </span>
                        <button type="button" class="link" onClick={() => setPlacing({ ids: ms.map((m) => m.id) })}>
                          Place as a row
                        </button>
                      </div>
                      <div class="pal-items">
                        <For each={ms}>
                          {(m) => (
                            <button type="button" class="chip" onClick={() => setPlacing({ ids: [m.id] })}>
                              {m.code}
                            </button>
                          )}
                        </For>
                      </div>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </aside>
        </div>
      </section>
    </Show>
  );
}
