import { createSignal, onCleanup, onMount } from "solid-js";

// Width of an element, kept current with a ResizeObserver.
export function useWidth(el: () => HTMLElement | undefined, initial = 600) {
  const [w, setW] = createSignal(initial);
  onMount(() => {
    const node = el();
    if (!node) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.floor(e.contentRect.width))));
    ro.observe(node);
    onCleanup(() => ro.disconnect());
  });
  return w;
}
