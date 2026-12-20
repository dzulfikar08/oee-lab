// Count board for the current shift: target to date against good parts, with scrap and rework,
// per line and machine. Quantities follow ISO 22400: good (GQ, right first time), scrap (SQ),
// rework (RQ); produced PQ = GQ + SQ + RQ; quality ratio = GQ / PQ.
// Counts arrive live over the stream; the target follows the planned time the rollups report.
import { createMemo, createSignal, For, Show } from "solid-js";
import { createQuery } from "@tanstack/solid-query";
import { api, type Machine } from "../api";
import { useCounts, useMeta, num, pct, time, clock, SHIFT_NAME, dur } from "../lib";
import { Status, areaName } from "../ui/Status";

type Tally = { target: number; good: number; scrap: number; rework: number };
const add = (a: Tally, b: Tally): Tally => ({ target: a.target + b.target, good: a.good + b.good, scrap: a.scrap + b.scrap, rework: a.rework + b.rework });
const ZERO: Tally = { target: 0, good: 0, scrap: 0, rework: 0 };
const quality = (t: Tally) => {
  const pq = t.good + t.scrap + t.rework;
  return pq ? t.good / pq : null;
};
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${num(Math.abs(n))}`;

export default function CountBoard() {
  const meta = useMeta();
  const counts = useCounts();
  const board = createQuery(() => ({ queryKey: ["report", "countboard"], queryFn: api.countboard, staleTime: 15_000 }));
  const [open, setOpen] = createSignal<Set<string>>(new Set());
  const toggle = (k: string) =>
    setOpen((s) => {
      const n = new Set(s);
      n.has(k) ? n.delete(k) : n.add(k);
      return n;
    });

  // Per machine: target to date = planned production time so far ÷ ideal cycle × target OEE
  // (good quantity is OEE × planned time ÷ ideal cycle, so this is what the plan expects by now).
  const perMachine = createMemo(() => {
    const b = board.data;
    const c = new Map((counts.data?.items ?? []).map((x) => [x.machine_id, x]));
    const out = new Map<number, Tally>();
    for (const m of b?.machines ?? []) {
      const live = c.get(m.machine_id);
      out.set(m.machine_id, {
        target: m.ideal_cycle_s > 0 ? Math.floor((m.planned_s * b!.target_oee) / m.ideal_cycle_s) : 0,
        good: live?.good ?? 0,
        scrap: live?.reject ?? 0,
        rework: live?.rework ?? 0,
      });
    }
    return out;
  });
  const lines = createMemo(() => {
    const g = new Map<string, { key: string; area: string; line: string; machines: Machine[]; t: Tally }>();
    for (const m of meta.data?.machines ?? []) {
      const k = `${m.area}/${m.line}`;
      if (!g.has(k)) g.set(k, { key: k, area: m.area, line: m.line, machines: [], t: ZERO });
      const e = g.get(k)!;
      e.machines.push(m);
      e.t = add(e.t, perMachine().get(m.id) ?? ZERO);
    }
    return [...g.values()];
  });
  const plant = createMemo(() => lines().reduce((a, l) => add(a, l.t), ZERO));
  const behind = (t: Tally) => t.target > 0 && t.good < t.target * 0.9;
  const elapsed = () => (board.data ? (clock() - Date.parse(board.data.shift_start)) / 1000 : 0);

  const Row = (p: { label: any; t: Tally; sub?: boolean; onClick?: () => void; expanded?: boolean }) => {
    const ach = () => (p.t.target ? p.t.good / p.t.target : null);
    return (
      <tr classList={{ behind: behind(p.t), sub: p.sub }}>
        <th scope="row">
          {p.onClick ? (
            <button type="button" class="row-toggle" aria-expanded={p.expanded} onClick={p.onClick}>
              {p.label}
            </button>
          ) : (
            p.label
          )}
        </th>
        <td>{num(p.t.target)}</td>
        <td class="good">{num(p.t.good)}</td>
        <td classList={{ neg: p.t.good - p.t.target < 0 }}>{signed(p.t.good - p.t.target)}</td>
        <td class="ach-col">
          <div class="ach-cell">
            <div class="ach">
              <div style={{ width: `${Math.min(100, (ach() ?? 0) * 100)}%` }} />
            </div>
            <span>{ach() === null ? "" : pct(ach())}</span>
          </div>
        </td>
        <td>{num(p.t.scrap)}</td>
        <td>{num(p.t.rework)}</td>
        <td>{pct(quality(p.t))}</td>
      </tr>
    );
  };

  return (
    <Show when={meta.data && board.data && counts.data} fallback={<Status q={[meta, board, counts]} what="the count board" />}>
      <section class="countboard">
        <header class="cb-head">
          <div>
            <div class="kpi-caption">
              {SHIFT_NAME[board.data!.shift_no]} shift, {time(board.data!.shift_start)} to {time(board.data!.shift_end)}, {dur(elapsed())} in
            </div>
            <dl class="cb-totals">
              <div>
                <dt>Target to date</dt>
                <dd>{num(plant().target)}</dd>
              </div>
              <div class="hero">
                <dt>Good</dt>
                <dd>{num(plant().good)}</dd>
              </div>
              <div>
                <dt>Difference</dt>
                <dd classList={{ neg: plant().good < plant().target }}>{signed(plant().good - plant().target)}</dd>
              </div>
              <div>
                <dt>Scrap</dt>
                <dd>{num(plant().scrap)}</dd>
              </div>
              <div>
                <dt>Rework</dt>
                <dd>{num(plant().rework)}</dd>
              </div>
              <div>
                <dt>Quality ratio</dt>
                <dd>{pct(quality(plant()))}</dd>
              </div>
            </dl>
          </div>
          <p class="hint cb-note">
            Target to date: planned production time so far ÷ ideal cycle × the target OEE of {pct(board.data!.target_oee)}. Good, scrap and rework as in ISO 22400 (GQ, SQ, RQ); quality ratio = good ÷
            (good + scrap + rework). Lines more than 10 % behind are marked. Select a line to see its machines.
          </p>
        </header>

        <table class="data cb-table">
          <thead>
            <tr>
              <th scope="col">Line</th>
              <th scope="col">Target</th>
              <th scope="col">Good</th>
              <th scope="col">Difference</th>
              <th scope="col">Achieved</th>
              <th scope="col">Scrap</th>
              <th scope="col">Rework</th>
              <th scope="col">Quality</th>
            </tr>
          </thead>
          <tbody>
            <For each={lines()}>
              {(l) => (
                <>
                  <Row
                    label={
                      <>
                        {areaName(l.area)} <strong>line {l.line.split("-l")[1]}</strong>
                      </>
                    }
                    t={l.t}
                    onClick={() => toggle(l.key)}
                    expanded={open().has(l.key)}
                  />
                  <Show when={open().has(l.key)}>
                    <For each={l.machines}>{(m) => <Row sub label={m.code} t={perMachine().get(m.id) ?? ZERO} />}</For>
                  </Show>
                </>
              )}
            </For>
          </tbody>
        </table>
      </section>
    </Show>
  );
}
