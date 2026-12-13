import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type GapRange,
  parseTimeframe,
  ReferenceSeriesStore,
  type SlotCalendar,
} from "../src/index.js";
import {
  computeGapRanges,
  type CoverageRecord,
  findGapAtTime,
  type TimeRange,
} from "../src/analytics/gaps.js";
import { formatRulerSummary, measureMove } from "../src/analytics/ruler.js";
import { DEFAULT_VOLATILITY_OPTIONS, estimateVolatility } from "../src/analytics/volatility.js";
import { toBar, type WireBar } from "./helpers.js";

interface AnalyticsFixture {
  name: string;
  description: string;
  timeframe: string;
  t0: number;
  lambda: number;
  minSamples: number;
  bars: WireBar[];
  volatilityChecks: {
    asOfSlot: number;
    excludeFormingSlot?: number;
    expect: { slot: number; samples: number; sigma: number | null };
  }[];
  rulerChecks: {
    name: string;
    fromSlot: number;
    toSlot: number;
    excludeFormingSlot?: number;
    extraBars?: WireBar[];
    expect: {
      status: "ok" | "insufficient-data" | "zero-volatility" | "same-slot";
      fromSlot: number;
      toSlot: number;
      fromPrice: number;
      toPrice: number;
      bars: number;
      gapSlots: number;
      change: number;
      changePct: number;
      logReturn: number;
      sigmaPerBar: number | null;
      zScore: number | null;
    };
  }[];
  zeroVolatility: {
    bars: WireBar[];
    fromSlot: number;
    toSlot: number;
    expect: {
      status: "zero-volatility";
      fromSlot: number;
      toSlot: number;
      fromPrice: number;
      toPrice: number;
      bars: number;
      gapSlots: number;
      change: number;
      changePct: number;
      logReturn: number;
      sigmaPerBar: number;
      zScore: null;
    };
  };
}

const FIXTURE_PATH = new URL("../../../fixtures/conformance/analytics/ewma-sigma-ruler.json", import.meta.url).pathname;
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as AnalyticsFixture;

function make24x7Calendar(t0: number, stepSec = 60): SlotCalendar {
  return {
    id: "24x7-local",
    slotOf(t: number): number {
      return Math.floor((t - t0) / stepSec);
    },
    timeOf(k: number): number {
      return t0 + k * stepSec;
    },
    slotAtOrAfter(tSec: number): number {
      return Math.floor((tSec - t0) / stepSec);
    },
    isSessionBreak(): boolean {
      return false;
    },
  };
}

function makeStore(bars: WireBar[], timeframe = "1m"): ReferenceSeriesStore {
  const store = new ReferenceSeriesStore({ timeframe: parseTimeframe(timeframe) });
  store.setHistory(bars.map(toBar));
  return store;
}

describe("WS8 analytics: EWMA volatility", () => {
  const calendar = make24x7Calendar(fixture.t0, 60);
  const store = makeStore(fixture.bars, fixture.timeframe);

  it("exposes expected default options", () => {
    expect(DEFAULT_VOLATILITY_OPTIONS).toEqual({ lambda: 0.94, minSamples: 30 });
  });

  it("matches hand-computed EWMA fixture within 1e-12 across gaps and exclusions", () => {
    for (const vc of fixture.volatilityChecks) {
      const est = estimateVolatility(
        store,
        calendar,
        vc.asOfSlot,
        { lambda: fixture.lambda, minSamples: fixture.minSamples },
        vc.excludeFormingSlot,
      );
      expect(est.slot).toBe(vc.expect.slot);
      expect(est.samples).toBe(vc.expect.samples);
      if (vc.expect.sigma === null) {
        expect(est.sigma).toBeNaN();
      } else {
        expect(est.sigma).toBeCloseTo(vc.expect.sigma, 12);
        expect(Math.abs(est.sigma - vc.expect.sigma)).toBeLessThan(1e-12);
      }
    }
  });

  it("skips returns over gaps without resetting variance", () => {
    const beforeGap = estimateVolatility(store, calendar, 19);
    const rightAfterGap = estimateVolatility(store, calendar, 22);
    const nextBar = estimateVolatility(store, calendar, 23);

    // Gap at slots 20 and 21 contributes zero returns and preserves variance.
    expect(rightAfterGap.samples).toBe(beforeGap.samples);
    expect(rightAfterGap.sigma).toBe(beforeGap.sigma);

    // Slot 23 continues EWMA from slot 19's variance instead of resetting.
    const c22 = store.at(store.indexOf(calendar.timeOf(22)))!.c;
    const c23 = store.at(store.indexOf(calendar.timeOf(23)))!.c;
    const r = Math.log(c23 / c22);
    const expectedSigma = Math.sqrt(0.94 * beforeGap.sigma * beforeGap.sigma + 0.06 * r * r);
    expect(nextBar.samples).toBe(beforeGap.samples + 1);
    expect(Math.abs(nextBar.sigma - expectedSigma)).toBeLessThan(1e-12);
  });

  it("returns NaN sigma and 0 samples on empty store or single bar", () => {
    const empty = makeStore([], "1m");
    const res = estimateVolatility(empty, calendar, 10);
    expect(res).toEqual({ slot: 10, sigma: Number.NaN, samples: 0 });

    const one = makeStore([fixture.bars[0]!], "1m");
    expect(estimateVolatility(one, calendar, 0)).toEqual({ slot: 0, sigma: Number.NaN, samples: 0 });
  });
});

describe("WS8 analytics: sigma ruler", () => {
  const calendar = make24x7Calendar(fixture.t0, 60);

  for (const rc of fixture.rulerChecks) {
    it(`conformance case: ${rc.name}`, () => {
      const bars = rc.extraBars ? [...fixture.bars, ...rc.extraBars] : fixture.bars;
      const store = makeStore(bars, fixture.timeframe);
      const m = measureMove(
        store,
        calendar,
        rc.fromSlot,
        rc.toSlot,
        { lambda: fixture.lambda, minSamples: fixture.minSamples },
        rc.excludeFormingSlot,
      );

      expect(m.status).toBe(rc.expect.status);
      expect(m.fromSlot).toBe(rc.expect.fromSlot);
      expect(m.toSlot).toBe(rc.expect.toSlot);
      expect(m.fromPrice).toBeCloseTo(rc.expect.fromPrice, 12);
      expect(m.toPrice).toBeCloseTo(rc.expect.toPrice, 12);
      expect(m.bars).toBe(rc.expect.bars);
      expect(m.gapSlots).toBe(rc.expect.gapSlots);
      expect(Math.abs(m.change - rc.expect.change)).toBeLessThan(1e-12);
      expect(Math.abs(m.changePct - rc.expect.changePct)).toBeLessThan(1e-12);
      expect(Math.abs(m.logReturn - rc.expect.logReturn)).toBeLessThan(1e-12);

      if (rc.expect.sigmaPerBar === null) {
        expect(m.sigmaPerBar).toBeNaN();
      } else {
        expect(Math.abs(m.sigmaPerBar - rc.expect.sigmaPerBar)).toBeLessThan(1e-12);
      }
      if (rc.expect.zScore === null) {
        expect(m.zScore).toBeNaN();
      } else {
        expect(Math.abs(m.zScore - rc.expect.zScore)).toBeLessThan(1e-12);
      }

      // Contract invariant: never report a calibrated tail probability.
      expect("probability" in m).toBe(false);
      expect("tailProbability" in m).toBe(false);
      expect(Object.keys(m).sort()).toEqual([
        "bars",
        "change",
        "changePct",
        "fromPrice",
        "fromSlot",
        "gapSlots",
        "logReturn",
        "sigmaPerBar",
        "status",
        "toPrice",
        "toSlot",
        "zScore",
      ]);
    });
  }

  it("handles zero-volatility flat series", () => {
    const store = makeStore(fixture.zeroVolatility.bars, fixture.timeframe);
    const m = measureMove(store, calendar, fixture.zeroVolatility.fromSlot, fixture.zeroVolatility.toSlot);
    expect(m.status).toBe("zero-volatility");
    expect(m.sigmaPerBar).toBe(0);
    expect(m.zScore).toBeNaN();
    expect(m.change).toBe(0);
    expect(m.logReturn).toBe(0);
  });

  it("never lets a forming bar alter sigma or z-score", () => {
    const cleanStore = makeStore(fixture.bars, fixture.timeframe);
    const baseline = measureMove(cleanStore, calendar, 36, 42);

    // Add an extreme forming bar at slot 36? No, add forming bar at slot 43 and test both
    // (a) measuring from 36 to 42 with forming bar at 43, and
    // (b) measuring from 37 to 42 when slot 37 is marked forming vs absent/excluded.
    const withExtremeForming = makeStore(
      [...fixture.bars, [calendar.timeOf(43), 109, 500, 100, 400, null]],
      fixture.timeframe,
    );
    const measuredWithForming = measureMove(withExtremeForming, calendar, 36, 42, undefined, 43);
    expect(measuredWithForming).toEqual(baseline);

    // Also test a live-forming bar sitting at slot 36 via snapshot/ticks: excluding slot 36
    // produces the exact same sigma as a store that ends at slot 35.
    const withoutSlot36 = makeStore(fixture.bars.filter((b) => b[0] < calendar.timeOf(36)), fixture.timeframe);
    const volAt35 = estimateVolatility(withoutSlot36, calendar, 35);
    const mWithExcluded36 = measureMove(cleanStore, calendar, 36, 42, undefined, 36);
    expect(mWithExcluded36.sigmaPerBar).toBe(volAt35.sigma);
  });

  it("falls back to floorIndex when endpoint lands over a gap or whitespace", () => {
    const store = makeStore(fixture.bars, fixture.timeframe);
    // Slot 38 is a gap; slot 37 has close 106.40. Slot 45 is whitespace after slot 42 (109.10).
    const m = measureMove(store, calendar, 38, 45);
    expect(m.status).toBe("ok");
    expect(m.fromPrice).toBe(106.4);
    expect(m.toPrice).toBe(109.1);
    expect(m.bars).toBe(7);
    // (38, 45] contains slots 39..42 (4 present) and 43,44,45 (3 empty).
    expect(m.gapSlots).toBe(3);
  });

  it("formats ruler summary cleanly for ok, gaps, negative moves, and statuses", () => {
    expect(
      formatRulerSummary({
        status: "ok",
        fromSlot: 10,
        toSlot: 33,
        fromPrice: 77173.91,
        toPrice: 78593.91,
        bars: 23,
        gapSlots: 0,
        change: 1420,
        changePct: 1.84,
        logReturn: 0.01823,
        sigmaPerBar: 0.0016,
        zScore: 2.38,
      }),
    ).toBe("+1.84% · +1,420.00 · 23 bars · 2.4σ");

    expect(
      formatRulerSummary(
        {
          status: "ok",
          fromSlot: 10,
          toSlot: 11,
          fromPrice: 100,
          toPrice: 98,
          bars: 1,
          gapSlots: 1,
          change: -2,
          changePct: -2,
          logReturn: Math.log(0.98),
          sigmaPerBar: 0.01,
          zScore: -2.02,
        },
        3,
      ),
    ).toBe("-2.00% · -2.000 · 1 bar · -2.0σ · 1 gap");

    expect(
      formatRulerSummary({
        status: "insufficient-data",
        fromSlot: 1,
        toSlot: 5,
        fromPrice: 100,
        toPrice: 102,
        bars: 4,
        gapSlots: 2,
        change: 2,
        changePct: 2,
        logReturn: Math.log(1.02),
        sigmaPerBar: Number.NaN,
        zScore: Number.NaN,
      }),
    ).toBe("+2.00% · +2.00 · 4 bars · insufficient data · 2 gaps");

    expect(
      formatRulerSummary({
        status: "zero-volatility",
        fromSlot: 31,
        toSlot: 34,
        fromPrice: 100,
        toPrice: 100,
        bars: 3,
        gapSlots: 0,
        change: 0,
        changePct: 0,
        logReturn: 0,
        sigmaPerBar: 0,
        zScore: Number.NaN,
      }),
    ).toBe("0.00% · 0.00 · 3 bars · zero volatility");

    expect(
      formatRulerSummary({
        status: "same-slot",
        fromSlot: 5,
        toSlot: 5,
        fromPrice: 100,
        toPrice: 100,
        bars: 0,
        gapSlots: 0,
        change: 0,
        changePct: 0,
        logReturn: 0,
        sigmaPerBar: Number.NaN,
        zScore: Number.NaN,
      }),
    ).toBe("0.00% · 0.00 · 0 bars · same slot");

    // Empty store must never emit "NaN" in the formatted string.
    const empty = makeStore([], "1m");
    const emptySummary = formatRulerSummary(measureMove(empty, calendar, 1, 5));
    expect(emptySummary).not.toContain("NaN");
    expect(emptySummary).toBe("4 bars · insufficient data · 4 gaps");
  });
});

describe("WS8 analytics: gap classification and lookup", () => {
  const t0 = 1797148800;
  const calendar = make24x7Calendar(t0, 60);
  const slotTime = (k: number) => calendar.timeOf(k);
  const barAt = (k: number, c = 100): WireBar => [slotTime(k), c, c + 1, c - 1, c, null];

  it("classifies and coalesces all four GapKinds with strict priority", () => {
    // Earliest bar is at slot 5; slots 0..4 are before minKnownSlot unless covered/pending.
    // Present bars: 5, 10, 15, 20.
    // Gap layout:
    //   0..2   -> before minKnownSlot (ignored!)
    //   3..4   -> pending (even though before first bar, pending pulls minKnownSlot to 3!)
    //   6..7   -> missing (no coverage, no pending)
    //   8..9   -> absent-in-source (coverage unknown)
    //   11..12 -> no-trades (coverage no-trades, overlapping unknown to test priority)
    //   13..14 -> pending (overlaps both coverage kinds to verify pending wins!)
    //   16..18 -> missing
    //   19     -> absent-in-source
    //   21..25 -> past latestExpectedSlot = 20 (whitespace: MUST NOT be marked missing!)
    const store = makeStore([barAt(5), barAt(10), barAt(15), barAt(20)], "1m");

    const coverage: CoverageRecord[] = [
      { from: slotTime(8), to: slotTime(14), absentMeans: "unknown" },
      { from: slotTime(11), to: slotTime(14), absentMeans: "no-trades" },
      { from: slotTime(19), to: slotTime(20), absentMeans: "unknown" },
    ];
    const pending: TimeRange[] = [
      { from: slotTime(3), to: slotTime(4) },
      { from: slotTime(13), to: slotTime(14) },
    ];

    const gaps = computeGapRanges(store, calendar, 0, 25, coverage, pending, 20);
    expect(gaps).toEqual<GapRange[]>([
      { from: slotTime(3), to: slotTime(4), kind: "pending" },
      { from: slotTime(6), to: slotTime(7), kind: "missing" },
      { from: slotTime(8), to: slotTime(9), kind: "absent-in-source" },
      { from: slotTime(11), to: slotTime(12), kind: "no-trades" },
      { from: slotTime(13), to: slotTime(14), kind: "pending" },
      { from: slotTime(16), to: slotTime(18), kind: "missing" },
      { from: slotTime(19), to: slotTime(19), kind: "absent-in-source" },
    ]);

    // Check findGapAtTime at boundaries, interior, bar slots, and whitespace.
    expect(findGapAtTime(gaps, slotTime(0))).toBeNull();
    expect(findGapAtTime(gaps, slotTime(2))).toBeNull();
    expect(findGapAtTime(gaps, slotTime(3))).toEqual({ from: slotTime(3), to: slotTime(4), kind: "pending" });
    expect(findGapAtTime(gaps, slotTime(4))).toEqual({ from: slotTime(3), to: slotTime(4), kind: "pending" });
    expect(findGapAtTime(gaps, slotTime(5))).toBeNull();
    expect(findGapAtTime(gaps, slotTime(7))).toEqual({ from: slotTime(6), to: slotTime(7), kind: "missing" });
    expect(findGapAtTime(gaps, slotTime(12))).toEqual({ from: slotTime(11), to: slotTime(12), kind: "no-trades" });
    expect(findGapAtTime(gaps, slotTime(17))).toEqual({ from: slotTime(16), to: slotTime(18), kind: "missing" });
    expect(findGapAtTime(gaps, slotTime(19))).toEqual({ from: slotTime(19), to: slotTime(19), kind: "absent-in-source" });
    expect(findGapAtTime(gaps, slotTime(20))).toBeNull();
    expect(findGapAtTime(gaps, slotTime(22))).toBeNull();
    expect(findGapAtTime(gaps, Number.NaN)).toBeNull();
  });

  it("does not mark un-scrolled-to slots before earliest known data as missing", () => {
    const store = makeStore([barAt(50), barAt(52)], "1m");
    const gaps = computeGapRanges(store, calendar, 0, 55, [], [], 52);
    // Slots 0..49 are before firstBarSlot=50 (no pending/coverage), 53..55 are after latestExpectedSlot=52.
    expect(gaps).toEqual([{ from: slotTime(51), to: slotTime(51), kind: "missing" }]);
  });

  it("returns no gaps for an empty store with no coverage and no pending ranges", () => {
    const empty = makeStore([], "1m");
    expect(computeGapRanges(empty, calendar, 0, 100, [], [], 90)).toEqual([]);
  });

  it("does not coalesce gaps of the same kind when a present bar separates them", () => {
    const store = makeStore([barAt(10), barAt(12), barAt(14)], "1m");
    const gaps = computeGapRanges(store, calendar, 10, 14, [], [], 14);
    expect(gaps).toEqual([
      { from: slotTime(11), to: slotTime(11), kind: "missing" },
      { from: slotTime(13), to: slotTime(13), kind: "missing" },
    ]);
  });

  it("handles session calendars where closed-market gaps have no slots", () => {
    // Session 1: slots 0, 1 at t0 + 0, t0 + 60. Closed overnight. Session 2: slots 2, 3 at t0 + 3600, t0 + 3660.
    const times = [t0, t0 + 60, t0 + 3600, t0 + 3660];
    const sessionCal: SlotCalendar = {
      id: "session-test",
      slotOf(t: number): number {
        return times.indexOf(t);
      },
      timeOf(k: number): number {
        return times[k]!;
      },
      slotAtOrAfter(tSec: number): number {
        for (let i = 0; i < times.length; i++) {
          if (times[i]! + 60 > tSec) return i;
        }
        return times.length;
      },
      isSessionBreak(k: number): boolean {
        return k === 1;
      },
    };
    const store = makeStore([[times[0]!, 100, 101, 99, 100, null], [times[3]!, 102, 103, 101, 102, null]], "1m");
    const gaps = computeGapRanges(store, sessionCal, 0, 3, [], [], 3);
    expect(gaps).toEqual([{ from: times[1]!, to: times[2]!, kind: "missing" }]);
  });
});
