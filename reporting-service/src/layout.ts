// Floor layout documents: validation and a sensible first layout generated from master data.
// Units are metres; the origin is the top-left corner of the building.
import Ajv2020 from "ajv/dist/2020";
import type { Sql } from "./db";

export type Pt = [number, number];
export type LayoutDoc = {
  width: number;
  height: number;
  machines: { machine_id: number; x: number; y: number; w: number; h: number; rot: 0 | 90 }[];
  walkways: { id: string; points: Pt[]; width: number }[];
  zones: { id: string; label: string; x: number; y: number; w: number; h: number }[];
  pois: { id: string; label: string; x: number; y: number }[];
};

const num = (min: number, max: number) => ({ type: "number", minimum: min, maximum: max });
const id = { type: "string", pattern: "^[a-zA-Z0-9_-]{1,40}$" };
const label = { type: "string", minLength: 1, maxLength: 60 };
const schema = {
  type: "object",
  additionalProperties: false,
  required: ["width", "height", "machines", "walkways", "zones", "pois"],
  properties: {
    width: num(10, 1000),
    height: num(10, 1000),
    machines: {
      type: "array",
      maxItems: 2000,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["machine_id", "x", "y", "w", "h", "rot"],
        properties: { machine_id: { type: "integer", minimum: 1 }, x: num(-10, 1010), y: num(-10, 1010), w: num(0.5, 50), h: num(0.5, 50), rot: { enum: [0, 90] } },
      },
    },
    walkways: {
      type: "array",
      maxItems: 500,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "points", "width"],
        properties: {
          id,
          width: num(0.5, 10),
          points: { type: "array", minItems: 2, maxItems: 200, items: { type: "array", minItems: 2, maxItems: 2, items: num(-10, 1010) } },
        },
      },
    },
    zones: {
      type: "array",
      maxItems: 200,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "label", "x", "y", "w", "h"],
        properties: { id, label, x: num(-10, 1010), y: num(-10, 1010), w: num(1, 1000), h: num(1, 1000) },
      },
    },
    pois: {
      type: "array",
      maxItems: 100,
      items: { type: "object", additionalProperties: false, required: ["id", "label", "x", "y"], properties: { id, label, x: num(-10, 1010), y: num(-10, 1010) } },
    },
  },
};
const validate = new Ajv2020({ strict: true }).compile(schema);

export async function checkLayout(sql: Sql, doc: unknown): Promise<string | null> {
  if (!validate(doc)) {
    const e = validate.errors?.[0];
    return `${e?.instancePath || "layout"} ${e?.message}`;
  }
  const d = doc as LayoutDoc;
  const ids = d.machines.map((m) => m.machine_id);
  if (new Set(ids).size !== ids.length) return "a machine is placed twice";
  if (ids.length) {
    const [{ n }] = await sql`select count(*)::int n from machine where id = any(${ids}::int[])`;
    if (n !== ids.length) return "the layout places a machine that does not exist";
  }
  const all = [...d.walkways.map((w) => w.id), ...d.zones.map((z) => z.id), ...d.pois.map((p) => p.id)];
  if (new Set(all).size !== all.length) return "two shapes share an id";
  return null;
}

// First layout: each area is a hall, each line a row of machines along its own aisle,
// halls joined by a perimeter walkway and a central corridor.
const FOOTPRINT: Record<string, [number, number]> = {
  moulding: [4, 2.5],
  smt: [5, 1.6],
  assembly: [2.6, 2],
  test: [2, 1.6],
  packing: [3, 2],
};
const HALLS: Record<string, { x: number; y: number; w: number; h: number; label: string }> = {
  moulding: { x: 4, y: 4, w: 56, h: 41, label: "Moulding hall" },
  smt: { x: 60, y: 4, w: 40, h: 41, label: "SMT" },
  test: { x: 100, y: 4, w: 46, h: 41, label: "Test" },
  assembly: { x: 4, y: 45, w: 86, h: 41, label: "Assembly hall" },
  packing: { x: 90, y: 45, w: 56, h: 41, label: "Packing" },
};

export async function defaultLayout(sql: Sql): Promise<LayoutDoc> {
  const rows = await sql<{ id: number; area: string; line: string }[]>`
    select m.id, a.code area, l.code line from machine m join line l on l.id = m.line_id join area a on a.id = l.area_id
    order by a.code, l.code, m.code`;
  const doc: LayoutDoc = { width: 150, height: 90, machines: [], walkways: [], zones: [], pois: [] };
  const r1 = (v: number) => Math.round(v * 2) / 2;
  // Perimeter loop and the central corridor
  doc.walkways.push({
    id: "perimeter",
    width: 2.4,
    points: [
      [4, 4],
      [146, 4],
      [146, 86],
      [4, 86],
      [4, 4],
    ],
  });
  doc.walkways.push({
    id: "corridor",
    width: 3,
    points: [
      [4, 45],
      [146, 45],
    ],
  });
  for (const [area, hall] of Object.entries(HALLS)) {
    // The hall's floor area sits inside the walkways that surround it.
    const zx = hall.x + (hall.x <= 4 ? 1.5 : 1),
      zy = hall.y + 1.6;
    const zr = hall.x + hall.w - (hall.x + hall.w >= 146 ? 1.5 : 1),
      zb = hall.y + hall.h - 1.6;
    doc.zones.push({ id: `zone-${area}`, label: hall.label, x: zx, y: zy, w: zr - zx, h: zb - zy });
    const lines = [...new Set(rows.filter((r) => r.area === area).map((r) => r.line))];
    const pitch = (zb - zy - 2.5) / lines.length;
    const [w, h] = FOOTPRINT[area] ?? [3, 2];
    // A spine on each inner side of the hall connects its aisles to the perimeter and the corridor
    for (const sx of [hall.x, hall.x + hall.w].filter((x) => x > 4 && x < 146)) {
      const id = `spine-${Math.round(sx)}-${hall.y < 45 ? "n" : "s"}`;
      if (!doc.walkways.some((x) => x.id === id))
        doc.walkways.push({
          id,
          width: 2,
          points: [
            [sx, hall.y < 45 ? 4 : 45],
            [sx, hall.y < 45 ? 45 : 86],
          ],
        });
    }
    lines.forEach((line, i) => {
      const aisleY = r1(zy + 3 + i * pitch);
      // Aisles run wall to wall, so they meet the perimeter or the spines.
      doc.walkways.push({
        id: `aisle-${line}`,
        width: 1.6,
        points: [
          [hall.x, aisleY],
          [hall.x + hall.w, aisleY],
        ],
      });
      const ms = rows.filter((r) => r.line === line);
      const step = (zr - zx - 3) / ms.length;
      ms.forEach((m, k) => {
        doc.machines.push({ machine_id: m.id, x: r1(zx + 1.5 + k * step + (step - w) / 2), y: r1(aisleY + 1.3), w, h, rot: 0 });
      });
    });
  }
  doc.pois.push({ id: "maintenance", label: "Maintenance", x: 75, y: 45 });
  doc.pois.push({ id: "entrance", label: "Entrance", x: 4, y: 45 });
  doc.pois.push({ id: "stores", label: "Spare parts", x: 146, y: 65 });
  return doc;
}
