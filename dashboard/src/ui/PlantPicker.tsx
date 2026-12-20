// Plant switcher in the header. Each plant is its own page (/sg01/, /mx01/): switching loads it
// fresh, with that plant's timezone, live connection and data. "All plants" is the overview.
import { createResource } from "solid-js";
import { Select } from "./Select";
import { SITE, plants } from "../site";

export function PlantPicker() {
  const [list] = createResource(plants);
  const options = () => [{ value: "", label: "All plants" }, ...(list() ?? [{ site: SITE! }]).map((p) => ({ value: p.site, label: `Plant ${p.site}` }))];
  return (
    <Select
      label="Plant"
      class="plant-pick"
      options={options()}
      value={SITE ?? ""}
      onChange={(v) => {
        if (v !== SITE) location.href = v ? `/${v}/${location.hash}` : "/";
      }}
    />
  );
}
