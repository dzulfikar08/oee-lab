import { expect, test } from "bun:test";
import { buildGraph, route } from "../src/layout/route";

// A corridor along y=0 from x=0 to 20, an aisle down from x=10 (T-junction), and a
// separate aisle that crosses the corridor at x=16.
const walkways = [
  {
    id: "corridor",
    width: 2,
    points: [
      [0, 0],
      [20, 0],
    ] as [number, number][],
  },
  {
    id: "aisle",
    width: 2,
    points: [
      [10, 0],
      [10, 10],
    ] as [number, number][],
  },
  {
    id: "cross",
    width: 2,
    points: [
      [16, -5],
      [16, 5],
    ] as [number, number][],
  },
];

test("routes follow walkways through T-junctions", () => {
  const r = route(buildGraph(walkways), [0, 0], [11, 10])!;
  expect(r).not.toBeNull();
  // 10 m along the corridor, 10 m down the aisle, 1 m to the machine
  expect(r.length).toBeCloseTo(21, 6);
});

test("crossings connect", () => {
  const r = route(buildGraph(walkways), [0, 0], [16, 5])!;
  expect(r.length).toBeCloseTo(21, 6);
});

test("an end that stops inside another walkway's width still joins it", () => {
  const ws = [
    walkways[0],
    {
      id: "short",
      width: 2,
      points: [
        [5, 0.8],
        [5, 8],
      ] as [number, number][],
    },
  ];
  const r = route(buildGraph(ws), [0, 0], [5, 8]);
  expect(r).not.toBeNull();
  expect(r!.length).toBeLessThan(14.5);
});

test("a machine next to a walkway that does not connect gives no route", () => {
  const ws = [
    walkways[0],
    {
      id: "island",
      width: 2,
      points: [
        [0, 30],
        [10, 30],
      ] as [number, number][],
    },
  ];
  expect(route(buildGraph(ws), [0, 0], [5, 31])).toBeNull();
});
