import { expect, it } from "vitest";
import { structure, studies } from "../src/analytics/studies.js";
import { formatPrice } from "../src/scale/priceScale.js";
const bars = Array.from({ length: 220 }, (_, i) => ({ t: i * 60, o: i, l: i, h: i + 1, c: i + 1, v: 10 }));
it("checks warm-up and known values on a linear series", () => {
  const s = studies(bars);
  expect(s.ma50[48]).toBeNaN();
  expect(s.ma50[49]).toBe(25.5);
  expect(s.ma200[199]).toBe(100.5);
  expect(s.rsi[14]).toBe(100);
  expect(s.macd[25]).toBeCloseTo(7);
  expect(s.histogram[33]).toBeCloseTo(0);
  expect(s.flow[19]).toBe(1);
  const broken = studies(bars.map((b, i) => (i === 19 ? { ...b, v: NaN } : b)));
  expect(broken.flow[38]).toBeNaN();
  expect(broken.flow[39]).toBe(1);
  expect(formatPrice(64321.5, { precision: 2, minMove: 0.01, usd: true })).toBe("$64,321.50");
});
it("requires repeated pivots and draws the technical range even with no pivots", () => {
  const marks = structure(bars);
  expect(marks.map((m) => m.kind)).toEqual(["high", "midpoint", "low"]);
  expect(marks[1]!.p1).toBe(210);
  const wave = Array.from({ length: 30 }, (_, i) => {
    const n = [5, 7, 10, 8, 5, 3, 1, 3][i % 8]!;
    return { t: i * 60, o: n, h: n + 1, l: n - 1, c: n, v: NaN };
  });
  const found = structure(wave);
  expect(found.find((m) => m.kind === "support")?.evidence).toEqual([360, 840, 1320]);
  expect(found.find((m) => m.kind === "resistance")?.p1).toBe(11);
  expect(structure(wave.slice(0, 6))).toEqual([]);
});
