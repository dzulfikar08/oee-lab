// The tower lamp: five stacked segments, the lit one in its colour. Used on tiles, legends and the definitions screen.
import { For } from "solid-js";

const STACK = ["RED", "YELLOW", "GREEN", "BLUE", "WHITE"];

export function Lamp(props: { code?: string; hex?: string; size?: "s" | "m" | "l" }) {
  return (
    <span class={`lamp lamp-${props.size ?? "m"}`} role="img" aria-label={props.code ? `${props.code.toLowerCase()} lamp` : "lamp off"}>
      <For each={STACK}>
        {(c) => <span class="seg" style={props.code === c ? { background: props.hex, "box-shadow": `0 0 8px ${props.hex}66` } : {}} />}
      </For>
    </span>
  );
}

export function Swatch(props: { hex?: string; code?: string }) {
  return <span class="swatch" style={{ background: props.hex }} aria-hidden="true" title={props.code} />;
}
