// Floor layout document (metres, origin top-left), as stored by the reporting service.
export type Pt = [number, number];
export type PlacedMachine = { machine_id: number; x: number; y: number; w: number; h: number; rot: 0 | 90 };
export type Walkway = { id: string; points: Pt[]; width: number };
export type Zone = { id: string; label: string; x: number; y: number; w: number; h: number };
export type Poi = { id: string; label: string; x: number; y: number };
export type LayoutDoc = { width: number; height: number; machines: PlacedMachine[]; walkways: Walkway[]; zones: Zone[]; pois: Poi[] };
export type LayoutRow = { revision: number; doc: LayoutDoc; note: string; created_by: string; created_at: string | null };

// Drawn size: a machine turned 90 degrees swaps width and depth.
export const box = (m: PlacedMachine) => (m.rot === 90 ? { x: m.x, y: m.y, w: m.h, h: m.w } : { x: m.x, y: m.y, w: m.w, h: m.h });
export const center = (m: PlacedMachine): Pt => {
  const b = box(m);
  return [b.x + b.w / 2, b.y + b.h / 2];
};
