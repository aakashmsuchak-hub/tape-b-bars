import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type FontSpec,
  parseTimeframe,
  type PriceFormat,
  type PriceScaleMode,
  type TextMeasurer,
  type TimeZoneResolver,
} from "../src/index.js";
import { createPriceScale, formatPrice, generatePriceTicks } from "../src/scale/priceScale.js";
import {
  createTimeScale,
  formatTimeLabel,
  generateTimeTicks,
  TIME_TICK_WEIGHT,
} from "../src/scale/timeScale.js";
import { createSlotCalendar } from "../src/time/calendar.js";

const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s) / 1000;

const monoMeasurer: TextMeasurer = {
  measure(text: string, font: FontSpec): number {
    return text.length * font.size * 0.62;
  },
};

const FONT: FontSpec = {
  family: '"IBM Plex Mono", monospace',
  size: 11,
  weight: 500,
};

const nyResolver: TimeZoneResolver = {
  offsetSeconds(tz: string, tSec: number): number {
    if (tz === "UTC" || tz === "Etc/UTC") return 0;
    if (tz === "America/New_York") {
      const spring = utc(2026, 3, 8, 7, 0, 0);
      const fall = utc(2026, 11, 1, 6, 0, 0);
      return tSec >= spring && tSec < fall ? -14_400 : -18_000;
    }
    return 0;
  },
};

interface ScaleFixture {
  timeScales: {
    barSpacing: number;
    rightSlot: number;
    width: number;
    slotToX: { slot: number; expect: number }[];
    xToSlot: { x: number; expect: number }[];
    visibleSlots: { from: number; to: number };
  }[];
  priceScales: {
    mode: PriceScaleMode;
    min: number;
    max: number;
    base?: number;
    height: number;
    priceToY: { price: number; expect: number }[];
    yToPrice: { y: number; expect: number }[];
  }[];
  formatPrice: {
    price: number;
    precision: number;
    minMove: number;
    mode: PriceScaleMode;
    base?: number;
    expect: string;
  }[];
}

const FIXTURE_PATH = new URL("../../../fixtures/conformance/scales/linear-price.json", import.meta.url).pathname;

describe("scales conformance & property tests", () => {
  it("passes fixtures/conformance/scales/linear-price.json", () => {
    const fx = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as ScaleFixture;
    const cal = createSlotCalendar("24x7", parseTimeframe("1m"));

    for (const tsCase of fx.timeScales) {
      const ts = createTimeScale(cal, tsCase.barSpacing, tsCase.rightSlot, tsCase.width);
      for (const p of tsCase.slotToX) expect(ts.slotToX(p.slot)).toBeCloseTo(p.expect, 9);
      for (const p of tsCase.xToSlot) expect(ts.xToSlot(p.x)).toBeCloseTo(p.expect, 9);
      expect(ts.visibleSlots()).toEqual(tsCase.visibleSlots);
    }

    for (const psCase of fx.priceScales) {
      const ps = createPriceScale(psCase.min, psCase.max, psCase.height, psCase.mode, psCase.base);
      for (const p of psCase.priceToY) expect(ps.priceToY(p.price)).toBeCloseTo(p.expect, 9);
      for (const p of psCase.yToPrice) expect(ps.yToPrice(p.y)).toBeCloseTo(p.expect, 9);
    }

    for (const fmt of fx.formatPrice) {
      const actual = formatPrice(
        fmt.price,
        { precision: fmt.precision, minMove: fmt.minMove },
        fmt.mode,
        fmt.base,
      );
      expect(actual).toBe(fmt.expect);
    }
  });

  it("TimeScale round-trips slotToX <-> xToSlot and visibleSlots bounds [0, width]", () => {
    const cal = createSlotCalendar("24x7", parseTimeframe("1m"));
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 120, noNaN: true }),
        fc.double({ min: -50_000, max: 50_000, noNaN: true }),
        fc.double({ min: 100, max: 2000, noNaN: true }),
        fc.double({ min: -10_000, max: 10_000, noNaN: true }),
        (barSpacing, rightSlot, width, slot) => {
          const scale = createTimeScale(cal, barSpacing, rightSlot, width);
          const x = scale.slotToX(slot);
          expect(scale.xToSlot(x)).toBeCloseTo(slot, 6);
          expect(scale.slotToX(scale.xToSlot(x))).toBeCloseTo(x, 6);
          const vis = scale.visibleSlots();
          expect(vis.from).toBeLessThanOrEqual(Math.floor(scale.xToSlot(0)));
          expect(vis.to).toBeGreaterThanOrEqual(Math.ceil(scale.xToSlot(width)));
        },
      ),
      { numRuns: 400 },
    );
  });

  it("PriceScale round-trips yToPrice(priceToY(p)) in linear, log, and percent modes", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<PriceScaleMode>("linear", "log", "percent"),
        fc.double({ min: 1, max: 50_000, noNaN: true }),
        fc.double({ min: 0.01, max: 50_000, noNaN: true }),
        fc.integer({ min: 120, max: 2000 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (mode, min, span, height, frac) => {
          const max = min + span;
          const base = (min + max) / 2;
          const scale = createPriceScale(min, max, height, mode, base);
          const p = min + frac * span;
          const y = scale.priceToY(p);
          expect(Number.isFinite(y)).toBe(true);
          expect(y).toBeGreaterThanOrEqual(-1e-6);
          expect(y).toBeLessThanOrEqual(height + 1e-6);
          const roundTrip = scale.yToPrice(y);
          expect(roundTrip).toBeCloseTo(p, 5);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("PriceScale handles degenerate inputs (min === max, height === 0, log <= 0) without NaN/Infinity", () => {
    for (const mode of ["linear", "log", "percent"] as const) {
      const flat = createPriceScale(100, 100, 300, mode, 100);
      expect(Number.isFinite(flat.priceToY(100))).toBe(true);
      expect(Number.isFinite(flat.yToPrice(150))).toBe(true);

      const zeroH = createPriceScale(100, 200, 0, mode, 150);
      expect(Number.isFinite(zeroH.priceToY(150))).toBe(true);
      expect(Number.isFinite(zeroH.yToPrice(0))).toBe(true);

      const nonPos = createPriceScale(-5, 0, 200, mode, 1);
      expect(Number.isFinite(nonPos.priceToY(-2))).toBe(true);
      expect(Number.isFinite(nonPos.yToPrice(100))).toBe(true);
    }
  });

  it("generatePriceTicks produces nice, collision-free ticks across heights 120–2000 px", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<PriceScaleMode>("linear", "log", "percent"),
        fc.double({ min: 10, max: 90_000, noNaN: true }),
        fc.double({ min: 0.5, max: 20_000, noNaN: true }),
        fc.integer({ min: 120, max: 2000 }),
        (mode, min, span, height) => {
          const max = min + span;
          const base = min + span * 0.4;
          const scale = createPriceScale(min, max, height, mode, base);
          const fmt: PriceFormat = { precision: 2, minMove: 0.01 };
          const ticks = generatePriceTicks(scale, fmt, monoMeasurer, FONT);
          for (let i = 0; i < ticks.length; i++) {
            const tick = ticks[i]!;
            expect(tick.pos).toBeGreaterThanOrEqual(0);
            expect(tick.pos).toBeLessThanOrEqual(height);
            expect(tick.label.length).toBeGreaterThan(0);
            if (i > 0) {
              const prev = ticks[i - 1]!;
              expect(tick.pos - prev.pos).toBeGreaterThanOrEqual(FONT.size * 2 - 1e-9);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("generateTimeTicks produces collision-free ticks across widths 120–2000 px and all timeframes", () => {
    const tfs = ["1m", "5m", "1h", "4h", "1d", "1w", "1M"].map(parseTimeframe);
    const sessions = ["24x7", "24x5", "us-equity"] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...sessions),
        fc.constantFrom(...tfs),
        fc.double({ min: 2, max: 80, noNaN: true }),
        fc.integer({ min: 120, max: 2000 }),
        fc.integer({ min: -50, max: 500 }),
        (session, tf, barSpacing, width, slotOffset) => {
          const cal = createSlotCalendar(session, tf, { timeZoneResolver: nyResolver });
          const baseSlot = cal.slotAtOrAfter(utc(2026, 3, 8, 12, 0, 0)) + slotOffset;
          const scale = createTimeScale(cal, barSpacing, baseSlot, width);
          const ticks = generateTimeTicks(scale, tf, "America/New_York", nyResolver, monoMeasurer, FONT);

          for (let i = 0; i < ticks.length; i++) {
            const cur = ticks[i]!;
            expect(cur.pos).toBeGreaterThanOrEqual(0);
            expect(cur.pos).toBeLessThanOrEqual(width);
            expect(cur.label.length).toBeGreaterThan(0);
            if (i > 0) {
              const prev = ticks[i - 1]!;
              const wCur = monoMeasurer.measure(cur.label, FONT);
              const wPrev = monoMeasurer.measure(prev.label, FONT);
              expect(cur.pos - prev.pos).toBeGreaterThanOrEqual(Math.max(wCur, wPrev) + 12 - 1e-9);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("generateTimeTicks aligns to America/New_York calendar boundaries across 2026-03-08 and 2026-11-01 DST transitions", () => {
    const tf = parseTimeframe("1h");
    const cal = createSlotCalendar("24x7", tf);

    // 2026-03-08 spring-forward: at barSpacing = 22, width = 800, 4h interval is chosen (88px/tick)
    // Ticks hit 00:00 EST (Mar 8 at 05:00 UTC), skip 02:00, and hit 04:00 EDT (08:00 UTC) — 3 UTC hours later!
    const rightSpring = cal.slotOf(utc(2026, 3, 9, 10, 0));
    const scaleSpring4h = createTimeScale(cal, 22, rightSpring, 800);
    const ticksSpring4h = generateTimeTicks(scaleSpring4h, tf, "America/New_York", nyResolver, monoMeasurer, FONT);
    expect(ticksSpring4h.map((t) => t.label)).toEqual(
      expect.arrayContaining(["Mar 8", "04:00", "08:00", "12:00", "16:00", "20:00", "Mar 9"]),
    );
    const tickMar8 = ticksSpring4h.find((t) => t.label === "Mar 8")!;
    const tick0400 = ticksSpring4h.find((t) => t.label === "04:00")!;
    expect(cal.timeOf(Math.round(scaleSpring4h.xToSlot(tickMar8.pos)))).toBe(utc(2026, 3, 8, 5, 0));
    expect(cal.timeOf(Math.round(scaleSpring4h.xToSlot(tick0400.pos)))).toBe(utc(2026, 3, 8, 8, 0));

    // At barSpacing = 12, 6h interval is chosen (72px/tick): 00:00 EST -> 06:00 EDT (5 UTC hours apart)
    const scaleSpring6h = createTimeScale(cal, 12, rightSpring, 800);
    const ticksSpring6h = generateTimeTicks(scaleSpring6h, tf, "America/New_York", nyResolver, monoMeasurer, FONT);
    const tickMar8_6h = ticksSpring6h.find((t) => t.label === "Mar 8")!;
    const tick0600 = ticksSpring6h.find((t) => t.label === "06:00" && t.pos > tickMar8_6h.pos)!;
    expect(cal.timeOf(Math.round(scaleSpring6h.xToSlot(tickMar8_6h.pos)))).toBe(utc(2026, 3, 8, 5, 0));
    expect(cal.timeOf(Math.round(scaleSpring6h.xToSlot(tick0600.pos)))).toBe(utc(2026, 3, 8, 10, 0));

    // 2026-11-01 fall-back (also 1st of month -> "Nov" with WEIGHT_MONTH):
    // at barSpacing = 12, 6h interval hits Nov 1 00:00 EDT (04:00 UTC) -> 06:00 EST (11:00 UTC, 7h apart)
    const rightFall = cal.slotOf(utc(2026, 11, 2, 11, 0));
    const scaleFall = createTimeScale(cal, 12, rightFall, 800);
    const ticksFall = generateTimeTicks(scaleFall, tf, "America/New_York", nyResolver, monoMeasurer, FONT);
    expect(ticksFall.map((t) => t.label)).toEqual(
      expect.arrayContaining(["Nov", "06:00", "12:00", "18:00", "Nov 2"]),
    );
    const tickNov1 = ticksFall.find((t) => t.label === "Nov")!;
    const tickFall06 = ticksFall.find((t) => t.label === "06:00" && t.pos > tickNov1.pos)!;
    expect(tickNov1.weight).toBe(TIME_TICK_WEIGHT.MONTH);
    expect(tickFall06.weight).toBe(TIME_TICK_WEIGHT.HOUR);
    expect(cal.timeOf(Math.round(scaleFall.xToSlot(tickNov1.pos)))).toBe(utc(2026, 11, 1, 4, 0));
    expect(cal.timeOf(Math.round(scaleFall.xToSlot(tickFall06.pos)))).toBe(utc(2026, 11, 1, 11, 0));

    // Weight priority across year > month > day > hour: 2026-01-01 00:00 EST (05:00 UTC) renders as "2026"
    const scaleNewYear = createTimeScale(cal, 12, cal.slotOf(utc(2026, 1, 2, 12, 0)), 800);
    const ticksNewYear = generateTimeTicks(scaleNewYear, tf, "America/New_York", nyResolver, monoMeasurer, FONT);
    const tick2026 = ticksNewYear.find((t) => t.label === "2026")!;
    expect(tick2026).toBeDefined();
    expect(tick2026.weight).toBe(TIME_TICK_WEIGHT.YEAR);
    expect(cal.timeOf(Math.round(scaleNewYear.xToSlot(tick2026.pos)))).toBe(utc(2026, 1, 1, 5, 0));

    // Day-and-longer session keys remain timezone-free UTC dates
    expect(formatTimeLabel(utc(2026, 12, 13), parseTimeframe("1d"), "America/New_York", nyResolver, TIME_TICK_WEIGHT.DAY)).toBe("Dec 13");
    expect(formatTimeLabel(utc(2026, 1, 1), parseTimeframe("1M"), "America/New_York", nyResolver, TIME_TICK_WEIGHT.YEAR)).toBe("2026");
  });
});
