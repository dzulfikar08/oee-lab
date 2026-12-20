import { Show } from "solid-js";

const AREAS: Record<string, string> = { moulding: "Moulding", smt: "SMT", assembly: "Assembly", test: "Test", packing: "Packing" };
export const areaName = (a: string) => AREAS[a] ?? a;

export function Status(props: { q: { isLoading: boolean; isError: boolean; error: Error | null; refetch: () => unknown }[]; what: string }) {
  const err = () => props.q.find((q) => q.isError);
  return (
    <Show when={err()} fallback={<p class="loading">Loading {props.what}…</p>}>
      <div class="error" role="alert">
        <p>
          Could not load {props.what}: {err()!.error?.message}
        </p>
        <button type="button" onClick={() => props.q.forEach((q) => q.refetch())}>
          Try again
        </button>
      </div>
    </Show>
  );
}
