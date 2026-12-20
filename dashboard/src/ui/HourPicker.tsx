// Date and hour picker in plant time (Singapore, UTC+8, no daylight saving). Definitions start on
// the hour, so the picker offers whole hours only. Opens in a Kobalte popover (focus trap, Escape closes).
import { Popover } from "@kobalte/core/popover";
import { createMemo, createSignal, For } from "solid-js";
import { Chevron } from "./Select";

const H = 36e5;
const OFFSET = 8 * H;
// Plant-local calendar fields of an instant.
const local = (t: number) => {
  const d = new Date(t + OFFSET);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours() };
};
const fromLocal = (y: number, m: number, d: number, h: number) => Date.UTC(y, m, d, h) - OFFSET;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DOW = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const SHIFT_STARTS = [6, 14, 22];

export function HourPicker(props: { label: string; value: string; onChange: (iso: string) => void; max?: string }) {
  const [open, setOpen] = createSignal(false);
  const v = () => local(Date.parse(props.value));
  const max = () => (props.max ? Date.parse(props.max) : Infinity);
  const [view, setView] = createSignal({ y: v().y, m: v().m });

  const days = createMemo(() => {
    const { y, m } = view();
    const first = new Date(Date.UTC(y, m, 1)).getUTCDay();
    const lead = (first + 6) % 7; // weeks start on Monday
    const n = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return [...Array(lead).fill(null), ...Array.from({ length: n }, (_, i) => i + 1)];
  });
  const pick = (y: number, m: number, d: number, h: number) => {
    const t = Math.min(fromLocal(y, m, d, h), Math.floor(max() / H) * H);
    props.onChange(new Date(t).toISOString());
  };
  const shiftMonth = (k: number) => {
    const { y, m } = view();
    const d = new Date(Date.UTC(y, m + k, 1));
    setView({ y: d.getUTCFullYear(), m: d.getUTCMonth() });
  };
  const label = () => {
    const x = v();
    return `${x.d} ${MONTHS[x.m].slice(0, 3)} ${x.y}, ${String(x.h).padStart(2, "0")}:00`;
  };

  return (
    <div class="field">
      <span class="field-label" id="hp-label">
        {props.label}
      </span>
      <Popover
        open={open()}
        onOpenChange={(o) => {
          setOpen(o);
          if (o) setView({ y: v().y, m: v().m });
        }}
        gutter={4}
        placement="bottom-start"
      >
        <Popover.Trigger class="kselect-trigger" aria-labelledby="hp-label hp-value">
          <span id="hp-value">{label()}</span>
          <Chevron />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content class="picker" aria-label="Pick a date and hour">
            <div class="picker-head">
              <button type="button" class="icon-btn" onClick={() => shiftMonth(-1)} aria-label="Previous month">
                ‹
              </button>
              <Popover.Title class="picker-title">
                {MONTHS[view().m]} {view().y}
              </Popover.Title>
              <button type="button" class="icon-btn" onClick={() => shiftMonth(1)} aria-label="Next month">
                ›
              </button>
            </div>
            <div class="picker-body">
              <div class="cal" role="grid" aria-label="Day">
                <For each={DOW}>
                  {(d) => (
                    <span class="cal-dow" aria-hidden="true">
                      {d}
                    </span>
                  )}
                </For>
                <For each={days()}>
                  {(d) =>
                    d === null ? (
                      <span />
                    ) : (
                      <button
                        type="button"
                        class="cal-day"
                        classList={{ on: d === v().d && view().m === v().m && view().y === v().y }}
                        disabled={fromLocal(view().y, view().m, d, 0) > max()}
                        onClick={() => pick(view().y, view().m, d, v().h)}
                        aria-label={`${d} ${MONTHS[view().m]} ${view().y}`}
                      >
                        {d}
                      </button>
                    )
                  }
                </For>
              </div>
              <div class="hours" role="listbox" aria-label="Hour">
                <For each={Array.from({ length: 24 }, (_, i) => i)}>
                  {(h) => (
                    <button
                      type="button"
                      role="option"
                      aria-selected={h === v().h}
                      class="hour"
                      classList={{ on: h === v().h, shift: SHIFT_STARTS.includes(h) }}
                      disabled={fromLocal(v().y, v().m, v().d, h) > max()}
                      onClick={() => {
                        pick(v().y, v().m, v().d, h);
                        setOpen(false);
                      }}
                      title={SHIFT_STARTS.includes(h) ? "Shift start" : undefined}
                    >
                      {String(h).padStart(2, "0")}:00
                    </button>
                  )}
                </For>
              </div>
            </div>
            <p class="picker-note">Plant time. Bold hours are shift starts.</p>
          </Popover.Content>
        </Popover.Portal>
      </Popover>
    </div>
  );
}
