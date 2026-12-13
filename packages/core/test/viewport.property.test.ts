import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Intent,
  nominalSeconds,
  parseTimeframe,
  type PriceScaleMode,
  ReferenceSeriesStore,
  type ViewportState,
} from "../src/index.js";
import { createTimeScale } from "../src/scale/timeScale.js";
import {
  advanceFollowLive,
  anchorSwitchViewport,
  compensatePrepend,
  computeAutoscale,
  createInitialViewport,
  MAX_BAR_SPACING,
  MIN_BAR_SPACING,
  reduceViewport,
  stepFling,
  type ViewportContext,
} from "../src/state/reducer.js";
import { createSlotCalendar } from "../src/time/calendar.js";

interface ViewportFixture {
  context: ViewportContext;
  initial: {
    lastDataSlot: number;
    expect: ViewportState;
  };
  steps: {
    name: string;
    intent: Intent;
    expect: Partial<ViewportState>;
  }[];
  anchoredSwitch: {
    fromSession: string;
    fromTimeframe: string;
    toSession: string;
    toTimeframe: string;
    barSpacing: number;
    anchorTimeSec: number;
    anchorX: number;
    width: number;
    expectDestTimeSec: number;
    expectDestSlot: number;
    expectRightSlot: number;
  };
  autoscale: {
    prevRange: { min: number; max: number } | null;
    dataMin: number;
    dataMax: number;
    allowContract: boolean;
    paddingFrac: number;
    expect: { min: number; max: number };
  }[];
}

const FIXTURE_PATH = new URL(
  "../../../fixtures/conformance/viewport/anchored-zoom-and-switch.json",
  import.meta.url,
).pathname;

const stateArb = fc.record<ViewportState>({
  rightSlot: fc.double({ min: -5000, max: 50_000, noNaN: true }),
  barSpacing: fc.double({ min: MIN_BAR_SPACING, max: MAX_BAR_SPACING, noNaN: true }),
  followLive: fc.boolean(),
  rightOffsetSlots: fc.integer({ min: 0, max: 30 }),
  priceMode: fc.constantFrom<PriceScaleMode>("linear", "log", "percent"),
  priceRange: fc.option(
    fc
      .tuple(fc.double({ min: 10, max: 1000, noNaN: true }), fc.double({ min: 1, max: 500, noNaN: true }))
      .map(([min, span]) => ({ min, max: min + span })),
    { nil: null },
  ),
});

const ctxArb = fc
  .record({
    width: fc.integer({ min: 120, max: 2000 }),
    height: fc.integer({ min: 120, max: 1200 }),
    firstDataSlot: fc.integer({ min: 0, max: 1000 }),
    dataCount: fc.integer({ min: 10, max: 5000 }),
    minPrice: fc.double({ min: 10, max: 1000, noNaN: true }),
    priceSpan: fc.double({ min: 1, max: 500, noNaN: true }),
  })
  .map(({ width, height, firstDataSlot, dataCount, minPrice, priceSpan }): ViewportContext => ({
    width,
    height,
    firstDataSlot,
    lastDataSlot: firstDataSlot + dataCount,
    minPrice,
    maxPrice: minPrice + priceSpan,
    currentPriceRange: { min: minPrice * 0.99, max: (minPrice + priceSpan) * 1.01 },
  }));

describe("viewport reducer conformance & property tests", () => {
  it("passes fixtures/conformance/viewport/anchored-zoom-and-switch.json", () => {
    const fx = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as ViewportFixture;
    let state = createInitialViewport(fx.initial.lastDataSlot);
    expect(state).toEqual(fx.initial.expect);

    for (const step of fx.steps) {
      state = reduceViewport(state, step.intent, fx.context);
      expect(state).toMatchObject(step.expect);
    }

    const sw = fx.anchoredSwitch;
    const fromCal = createSlotCalendar(sw.fromSession, parseTimeframe(sw.fromTimeframe));
    const toCal = createSlotCalendar(sw.toSession, parseTimeframe(sw.toTimeframe));
    const swInit = createInitialViewport(fromCal.slotAtOrAfter(sw.anchorTimeSec), { barSpacing: sw.barSpacing });
    const switched = anchorSwitchViewport(swInit, fromCal, toCal, sw.anchorTimeSec, sw.anchorX, sw.width);
    expect(switched.rightSlot).toBeCloseTo(sw.expectRightSlot, 9);
    const toScale = createTimeScale(toCal, switched.barSpacing, switched.rightSlot, sw.width);
    expect(toScale.xToSlot(sw.anchorX)).toBeCloseTo(sw.expectDestSlot, 9);
    expect(toCal.timeOf(Math.round(toScale.xToSlot(sw.anchorX)))).toBe(sw.expectDestTimeSec);

    for (const a of fx.autoscale) {
      const out = computeAutoscale(a.prevRange, a.dataMin, a.dataMax, a.allowContract, a.paddingFrac);
      expect(out.min).toBeCloseTo(a.expect.min, 9);
      expect(out.max).toBeCloseTo(a.expect.max, 9);
    }
  });

  it("keeps the slot under anchor x invariant under zoomAt", () => {
    const cal = createSlotCalendar("24x7", parseTimeframe("1m"));
    fc.assert(
      fc.property(
        stateArb,
        ctxArb,
        fc.double({ min: 0, max: 2000, noNaN: true }),
        fc.double({ min: 0.1, max: 10, noNaN: true }),
        (state, ctx, rawX, factor) => {
          const x = Math.min(ctx.width, rawX);
          const beforeScale = createTimeScale(cal, state.barSpacing, state.rightSlot, ctx.width);
          const anchorBefore = beforeScale.xToSlot(x);

          const next = reduceViewport(state, { kind: "zoomAt", x, factor }, ctx);
          expect(next.barSpacing).toBeGreaterThanOrEqual(MIN_BAR_SPACING);
          expect(next.barSpacing).toBeLessThanOrEqual(MAX_BAR_SPACING);

          const afterScale = createTimeScale(cal, next.barSpacing, next.rightSlot, ctx.width);
          const anchorAfter = afterScale.xToSlot(x);
          expect(anchorAfter).toBeCloseTo(anchorBefore, 6);
        },
      ),
      { numRuns: 400 },
    );
  });

  it("zoomAt(x, f) then zoomAt(x, 1/f) restores the viewport state when unclamped", () => {
    fc.assert(
      fc.property(
        stateArb,
        ctxArb,
        fc.double({ min: 0, max: 2000, noNaN: true }),
        fc.double({ min: 0.25, max: 4, noNaN: true }),
        (state, ctx, rawX, factor) => {
          const product = state.barSpacing * factor;
          fc.pre(product >= MIN_BAR_SPACING + 1e-6 && product <= MAX_BAR_SPACING - 1e-6);
          const x = Math.min(ctx.width, rawX);
          const zoomed = reduceViewport(state, { kind: "zoomAt", x, factor }, ctx);
          const restored = reduceViewport(zoomed, { kind: "zoomAt", x, factor: 1 / factor }, ctx);

          expect(restored.barSpacing).toBeCloseTo(state.barSpacing, 8);
          expect(restored.rightSlot).toBeCloseTo(state.rightSlot, 6);
          expect(restored.followLive).toBe(state.followLive);
          expect(restored.priceMode).toBe(state.priceMode);
          expect(restored.priceRange).toEqual(state.priceRange);
        },
      ),
      { numRuns: 400 },
    );
  });

  it("resize preserves rightSlot and barSpacing exactly", () => {
    fc.assert(
      fc.property(
        stateArb,
        ctxArb,
        fc.integer({ min: 100, max: 3000 }),
        fc.integer({ min: 100, max: 2000 }),
        (state, ctx, newWidth, newHeight) => {
          const next = reduceViewport(state, { kind: "resize", width: newWidth, height: newHeight }, ctx);
          expect(next.rightSlot).toBe(state.rightSlot);
          expect(next.barSpacing).toBe(state.barSpacing);
          expect(next.followLive).toBe(state.followLive);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("keeps visible time range identical when prepending historical bars", () => {
    const tf = parseTimeframe("1m");
    const cal = createSlotCalendar("24x7", tf);
    const t0 = 1_797_148_800;

    fc.assert(
      fc.property(
        fc.integer({ min: 20, max: 200 }),
        fc.integer({ min: 10, max: 500 }),
        fc.integer({ min: 120, max: 1600 }),
        fc.double({ min: MIN_BAR_SPACING, max: MAX_BAR_SPACING, noNaN: true }),
        (initialCount, prependCount, width, barSpacing) => {
          const store = new ReferenceSeriesStore({ timeframe: tf });
          const initialBars = Array.from({ length: initialCount }, (_, i) => ({
            t: t0 + i * 60,
            o: 100,
            h: 101,
            l: 99,
            c: 100.5,
            v: 1,
          }));
          store.setHistory(initialBars);

          const lastSlotBefore = cal.slotOf(store.last()!.t);
          const vp = createInitialViewport(lastSlotBefore, { barSpacing });
          const scaleBefore = createTimeScale(cal, vp.barSpacing, vp.rightSlot, width);
          const visBefore = scaleBefore.visibleSlots();
          const rangeBefore = [cal.timeOf(visBefore.from), cal.timeOf(visBefore.to)];

          // Prepend N older bars via mergeBars: epoch-anchored SlotCalendar keeps slotOf(t) unchanged!
          const olderBars = Array.from({ length: prependCount }, (_, i) => ({
            bar: {
              t: t0 - (prependCount - i) * 60,
              o: 98,
              h: 99,
              l: 97,
              c: 98.5,
              v: 1,
            },
            authority: "final" as const,
            asOf: 0,
          }));
          store.mergeBars(olderBars);

          const scaleAfter = createTimeScale(cal, vp.barSpacing, vp.rightSlot, width);
          const visAfter = scaleAfter.visibleSlots();
          const rangeAfter = [cal.timeOf(visAfter.from), cal.timeOf(visAfter.to)];
          expect(rangeAfter).toEqual(rangeBefore);

          // And under ordinal/origin-shift compensation, visible bar times stay identical too:
          const shifted = compensatePrepend(vp, prependCount);
          const shiftedLeftSlot = shifted.rightSlot - width / shifted.barSpacing;
          const origLeftSlot = vp.rightSlot - width / vp.barSpacing;
          expect(shiftedLeftSlot - prependCount).toBeCloseTo(origLeftSlot, 9);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("followLive advances exactly +1 slot per new bar, and ignores advances when false", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 1, max: 50 }),
        (lastSlot, offset, newBars) => {
          const liveVp = createInitialViewport(lastSlot, { rightOffsetSlots: offset, followLive: true });
          let cur = liveVp;
          for (let i = 1; i <= newBars; i++) {
            const next = advanceFollowLive(cur, lastSlot + i);
            expect(next.rightSlot - cur.rightSlot).toBe(1);
            cur = next;
          }
          expect(cur.rightSlot).toBe(lastSlot + newBars + offset);

          const pausedVp = createInitialViewport(lastSlot, { rightOffsetSlots: offset, followLive: false });
          expect(advanceFollowLive(pausedVp, lastSlot + newBars).rightSlot).toBe(pausedVp.rightSlot);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("anchorSwitchViewport keeps anchor time within <= 1 slot across timeframes and calendars", () => {
    const tfs = ["1m", "5m", "15m", "1h", "4h", "1d"].map(parseTimeframe);
    const sessions = ["24x7", "24x5", "us-equity"] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...sessions),
        fc.constantFrom(...tfs),
        fc.constantFrom(...tfs),
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 120, max: 1600 }),
        fc.double({ min: MIN_BAR_SPACING, max: MAX_BAR_SPACING, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (session, fromTf, toTf, slotStep, width, barSpacing, anchorFrac) => {
          const fromCal = createSlotCalendar(session, fromTf);
          const toCal = createSlotCalendar(session, toTf);
          const baseSlot = fromCal.slotAtOrAfter(1_797_120_000) + slotStep;
          const anchorTimeSec = fromCal.timeOf(baseSlot);
          const anchorX = anchorFrac * width;

          const state = createInitialViewport(baseSlot, { barSpacing });
          const switched = anchorSwitchViewport(state, fromCal, toCal, anchorTimeSec, anchorX, width);
          const toScale = createTimeScale(toCal, switched.barSpacing, switched.rightSlot, width);
          const destSlotFloat = toScale.xToSlot(anchorX);
          const destSlot = Math.round(destSlotFloat);
          expect(destSlotFloat).toBeCloseTo(destSlot, 6);

          const destTime = toCal.timeOf(destSlot);
          const prevTime = toCal.timeOf(destSlot - 1);
          const nextTime = toCal.timeOf(destSlot + 1);
          const oneSlotSpan = Math.max(nextTime - destTime, destTime - prevTime, nominalSeconds(toTf));
          expect(Math.abs(destTime - anchorTimeSec)).toBeLessThanOrEqual(oneSlotSpan);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("stepFling decays velocity monotonically and is frame-rate independent", () => {
    fc.assert(
      fc.property(
        stateArb,
        fc.double({ min: 0.05, max: 5, noNaN: true }),
        fc.constantFrom(-1, 1),
        fc.integer({ min: 4, max: 50 }),
        (state, speed, dir, dt) => {
          const vx = speed * dir;
          const oneBig = stepFling(state, vx, dt * 2);
          const step1 = stepFling(state, vx, dt);
          const step2 = stepFling(step1.state, step1.nextVx, dt);

          expect(Math.abs(step1.nextVx)).toBeLessThan(Math.abs(vx));
          expect(oneBig.state.rightSlot).toBeCloseTo(step2.state.rightSlot, 8);
          if (step2.active) {
            expect(oneBig.nextVx).toBeCloseTo(step2.nextVx, 8);
          }

          // Stepping long enough eventually stops cleanly
          let cur = state;
          let curVx = vx;
          let active = true;
          for (let i = 0; i < 500 && active; i++) {
            const res = stepFling(cur, curVx, 16);
            cur = res.state;
            curVx = res.nextVx;
            active = res.active;
          }
          expect(active).toBe(false);
          expect(curVx).toBe(0);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("computeAutoscale never contracts when allowContract is false", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 10, max: 1000, noNaN: true }),
        fc.double({ min: 1, max: 200, noNaN: true }),
        fc.double({ min: 10, max: 1000, noNaN: true }),
        fc.double({ min: 0, max: 200, noNaN: true }),
        (prevMin, prevSpan, dataMin, dataSpan) => {
          const prevRange = { min: prevMin, max: prevMin + prevSpan };
          const next = computeAutoscale(prevRange, dataMin, dataMin + dataSpan, false);
          expect(next.min).toBeLessThanOrEqual(prevRange.min);
          expect(next.max).toBeGreaterThanOrEqual(prevRange.max);
        },
      ),
      { numRuns: 300 },
    );
  });
});
