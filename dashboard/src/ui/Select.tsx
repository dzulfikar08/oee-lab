// Styled select on Kobalte's accessible listbox: keyboard, typeahead and screen readers work as with a native one.
import { Select as K } from "@kobalte/core/select";
import { Show, type JSX } from "solid-js";

export type Option<V extends string | number> = { value: V; label: string; hint?: string; swatch?: string; disabled?: boolean };

export function Select<V extends string | number>(props: { label: string; options: Option<V>[]; value: V; onChange: (v: V) => void; class?: string; placeholder?: string }) {
  const selected = () => props.options.find((o) => o.value === props.value) ?? null;
  return (
    <K<Option<V>>
      class={`field kselect ${props.class ?? ""}`}
      options={props.options}
      optionValue="value"
      optionTextValue="label"
      optionDisabled="disabled"
      value={selected()}
      onChange={(o) => o && props.onChange(o.value)}
      disallowEmptySelection
      gutter={4}
      itemComponent={(p) => (
        <K.Item item={p.item} class="kselect-item">
          <Show when={p.item.rawValue.swatch}>
            <span class="swatch" style={{ background: p.item.rawValue.swatch }} aria-hidden="true" />
          </Show>
          <K.ItemLabel class="kselect-item-label">{p.item.rawValue.label}</K.ItemLabel>
          <Show when={p.item.rawValue.hint}>
            <span class="kselect-hint">{p.item.rawValue.hint}</span>
          </Show>
          <K.ItemIndicator class="kselect-check">
            <Check />
          </K.ItemIndicator>
        </K.Item>
      )}
    >
      <K.Label class="field-label">{props.label}</K.Label>
      <K.Trigger class="kselect-trigger">
        <K.Value<Option<V>> class="kselect-value">
          {(s) => (
            <>
              <Show when={s.selectedOption()?.swatch}>
                <span class="swatch" style={{ background: s.selectedOption().swatch }} aria-hidden="true" />
              </Show>
              {s.selectedOption()?.label ?? props.placeholder}
            </>
          )}
        </K.Value>
        <K.Icon class="kselect-icon">
          <Chevron />
        </K.Icon>
      </K.Trigger>
      <K.Portal>
        <K.Content class="kselect-content">
          <K.Listbox class="kselect-listbox" />
        </K.Content>
      </K.Portal>
    </K>
  );
}

export const Chevron = (): JSX.Element => (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.5" />
  </svg>
);
const Check = (): JSX.Element => (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    <path d="M2 6.5 5 9l5-6" fill="none" stroke="currentColor" stroke-width="1.6" />
  </svg>
);
