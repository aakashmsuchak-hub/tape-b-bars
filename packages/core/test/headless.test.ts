import { describe, expect, it } from "vitest";
import {
  type Bar,
  BarFlag,
  type ChartDigest,
  type ChartEvents,
  type CrosshairEvent,
  DARK_THEME,
  type FontSpec,
  type GapRange,
  type Host,
  LIGHT_THEME,
  type NeedDataEvent,
  parseTimeframe,
  type Primitive,
  type Scene,
  type SeriesDescriptor,
  type StatusEvent,
  type TextMeasurer,
  type TimeZoneResolver,
} from "../src/index.js";
import { createHeadlessChart, type HeadlessChart } from "../src/headless.js";
import { buildScene, computeCandleBodyWidth, snapToDeviceHalfPixel } from "../src/scene/builder.js";
import { AxisWidthHysteresis, computeLayout } from "../src/scene/layout.js";

class ManualClock {
  #nowMs: number;
  constructor(initialMs = 1_797_148_800_000) {
    this.#nowMs = initialMs;
  }
  now(): number {
    return this.#nowMs;
  }
  set(ms: number): void {
    this.#nowMs = ms;
  }
  advance(ms: number): number {
    this.#nowMs += ms;
    return this.#nowMs;
  }
}

interface ScheduledTimer {
  readonly id: number;
  readonly fireAt: number;
  readonly cb: () => void;
  active: boolean;
}

interface ScheduledFrame {
  readonly id: number;
  readonly cb: (frameTimeMs: number) => void;
  active: boolean;
}

class ManualScheduler {
  readonly #clock: ManualClock;
  #nextId = 1;
  #frames: ScheduledFrame[] = [];
  #timers: ScheduledTimer[] = [];

  constructor(clock: ManualClock) {
    this.#clock = clock;
  }

  get pending(): number {
    let count = 0;
    for (const f of this.#frames) if (f.active) count++;
    for (const t of this.#timers) if (t.active) count++;
    return count;
  }

  requestFrame(cb: (frameTimeMs: number) => void): () => void {
    const item: ScheduledFrame = { id: this.#nextId++, cb, active: true };
    this.#frames.push(item);
    return () => {
      item.active = false;
    };
  }

  setTimer(ms: number, cb: () => void): () => void {
    const item: ScheduledTimer = {
      id: this.#nextId++,
      fireAt: this.#clock.now() + Math.max(0, ms),
      cb,
      active: true,
    };
    this.#timers.push(item);
    return () => {
      item.active = false;
    };
  }

  flushFrames(): number {
    let ran = 0;
    while (true) {
      const batch = this.#frames.filter((f) => f.active);
      if (batch.length === 0) break;
      this.#frames = this.#frames.filter((f) => !f.active && false);
      for (const f of batch) {
        if (!f.active) continue;
        f.active = false;
        ran++;
        f.cb(this.#clock.now());
      }
    }
    return ran;
  }

  advance(ms: number): void {
    const target = this.#clock.now() + ms;
    while (true) {
      let earliest: ScheduledTimer | null = null;
      for (const t of this.#timers) {
        if (!t.active) continue;
        if (t.fireAt <= target && (earliest === null || t.fireAt < earliest.fireAt)) {
          earliest = t;
        }
      }
      if (earliest === null) break;
      this.#clock.set(earliest.fireAt);
      earliest.active = false;
      earliest.cb();
      this.flushFrames();
    }
    this.#clock.set(target);
    this.flushFrames();
  }
}

function createTestHost(initialMs = 1_797_148_800_000): {
  host: Host;
  clock: ManualClock;
  scheduler: ManualScheduler;
} {
  const clock = new ManualClock(initialMs);
  const scheduler = new ManualScheduler(clock);
  const text: TextMeasurer = {
    measure(str: string, font: FontSpec): number {
      return str.length * font.size * 0.62;
    },
  };
  const timeZones: TimeZoneResolver = {
    offsetSeconds(tz: string): number {
      if (tz === "America/New_York") return -18_000;
      return 0;
    },
  };
  return {
    host: { clock, scheduler, text, timeZones },
    clock,
    scheduler,
  };
}

const BTC_1M: SeriesDescriptor = {
  symbol: "BTC/USD",
  timeframe: "1m",
  priceFormat: { precision: 2, minMove: 0.01 },
  session: "24x7",
  hasVolume: false,
  staleAfterMs: 60_000,
};

const AAPL_1M: SeriesDescriptor = {
  symbol: "AAPL",
  timeframe: "1m",
  priceFormat: { precision: 2, minMove: 0.01 },
  session: "us-equity",
  hasVolume: true,
  staleAfterMs: 60_000,
};

const T0 = 1_797_148_800; // aligned 1m / 5m / 1h boundary

function makeBars(startSec: number, count: number, stepSec = 60, basePrice = 100, withVol = false): Bar[] {
  const out: Bar[] = [];
  for (let i = 0; i < count; i++) {
    const t = startSec + i * stepSec;
    const wave = Math.sin(i * 0.35) * 2.5 + i * 0.05;
    const o = Number((basePrice + wave).toFixed(2));
    const c = Number((o + (i % 2 === 0 ? 0.6 : -0.4)).toFixed(2));
    const h = Number((Math.max(o, c) + 0.5).toFixed(2));
    const l = Number((Math.min(o, c) - 0.5).toFixed(2));
    out.push({ t, o, h, l, c, v: withVol ? 100 + i * 3 : Number.NaN });
  }
  return out;
}

describe("WS4 scene/layout", () => {
  it("computes layout cleanly at 360px and handles hasVolume true vs false", () => {
    const noVol = computeLayout(360, 480, 60, false);
    expect(noVol.width).toBe(360);
    expect(noVol.height).toBe(480);
    expect(noVol.priceAxis).toEqual({ x: 300, y: 0, w: 60, h: 456 });
    expect(noVol.timeAxis).toEqual({ x: 0, y: 456, w: 300, h: 24 });
    expect(noVol.plot).toEqual({ x: 0, y: 0, w: 300, h: 456 });
    expect(noVol.volumePane).toBeNull();

    const withVol = computeLayout(360, 480, 220, true);
    // Clamped to floor(360 * 0.35) = 126
    expect(withVol.priceAxis.w).toBe(126);
    expect(withVol.plot.w).toBe(234);
    expect(withVol.timeAxis.h).toBe(24);
    expect(withVol.volumePane).not.toBeNull();
    expect(withVol.volumePane!.h).toBe(Math.round(456 * 0.18));
    expect(withVol.plot.h + withVol.volumePane!.h + withVol.timeAxis.h).toBe(480);
    expect(withVol.volumePane!.y).toBe(withVol.plot.h);
  });

  it("clamps gracefully below 200x120 and maintains non-negative regions", () => {
    const small = computeLayout(120, 80, 70, true);
    expect(small.priceAxis.w).toBe(Math.floor(120 * 0.35));
    expect(small.plot.w).toBeGreaterThan(0);
    expect(small.plot.h).toBeGreaterThan(0);
    expect(small.volumePane).not.toBeNull();
    expect(small.plot.h + small.volumePane!.h + small.timeAxis.h).toBe(80);
  });

  it("AxisWidthHysteresis grows immediately, delays shrink, resets on >=, and suppresses alternating jitter", () => {
    const h = new AxisWidthHysteresis(60, 2000);
    expect(h.update(75, 0)).toBe(75);
    expect(h.update(55, 100)).toBe(75);
    expect(h.update(55, 2099)).toBe(75);
    expect(h.update(55, 2100)).toBe(55);

    // Reset timer when requiredWidth >= currentWidth
    expect(h.update(70, 2200)).toBe(70);
    expect(h.update(55, 2300)).toBe(70);
    expect(h.update(70, 3800)).toBe(70); // resets timer!
    expect(h.update(55, 3900)).toBe(70);
    expect(h.update(55, 5899)).toBe(70);
    expect(h.update(55, 5900)).toBe(55);

    // 1,000 alternating ticks (58 vs 66) settle at 66 and produce 0 width changes afterwards
    h.reset(66);
    let changes = 0;
    let prev = h.currentWidth;
    for (let i = 0; i < 1000; i++) {
      const next = h.update(i % 2 === 0 ? 58 : 66, i * 1000);
      if (next !== prev) {
        changes++;
        prev = next;
      }
    }
    expect(changes).toBe(0);
  });
});

describe("WS4 HeadlessChart lifecycle, data hygiene, and acceptance criteria", () => {
  it("preserves live ticks arriving before initial mergeHistory with 5s cutoff slack and explicit cutoff (AC-LIVE-09)", () => {
    const { host, clock } = createTestHost(T0 * 1000 + 25_000);
    const chart = createHeadlessChart(host);
    const needEvents: NeedDataEvent[] = [];
    chart.on("needData", (e) => needEvents.push(e));

    const key = chart.setSeries(BTC_1M);
    expect(needEvents).toHaveLength(1);
    expect(needEvents[0]!.reason).toBe("initial");
    expect(needEvents[0]!.key).toBe(key);

    // Live tick arrives in forming bucket T0 before initial history arrives.
    // Tick ts = T0*1000 + 17_000 is within the 5s cutoff slack of asOf = T0*1000 + 20_000!
    chart.pushTicks(key, [
      { ts: T0 * 1000 + 17_000, p: 109.25, seq: 1 },
    ]);

    // Merge history: T0 - 60 ends <= asOf (final), T0 is still open at asOf (snapshot, cutoff = asOf - 5000 = +15_000).
    chart.mergeHistory(key, {
      bars: [
        { t: T0 - 60, o: 100, h: 102, l: 99, c: 101, v: Number.NaN },
        { t: T0, o: 101, h: 105, l: 100.5, c: 104, v: Number.NaN },
      ],
      asOf: T0 * 1000 + 20_000,
    });

    // Hover the forming bar T0 to inspect the resolved Bar via public CrosshairEvent!
    let ch: CrosshairEvent | null = null;
    chart.on("crosshair", (e) => {
      ch = e;
    });
    const tsWidth = chart.layout().plot.w;
    // rightSlot = lastSlot (0) + 5 = 5; slot 0 is at x = plotW - 5*10
    chart.dispatch({ kind: "hover", x: tsWidth - 50, y: 100 });
    expect(ch).not.toBeNull();
    expect(ch!.bar).not.toBeNull();
    expect(ch!.bar!.o).toBe(101); // snapshot open preserved
    expect(ch!.bar!.h).toBe(109.25); // live tick raised high
    expect(ch!.bar!.l).toBe(100.5);
    expect(ch!.bar!.c).toBe(109.25); // live tick > cutoff (asOf - 5000) sets close!

    // Now test explicit tight cutoff where a tick <= cutoff does NOT beat snapshot close,
    // while a tick > cutoff DOES beat snapshot close.
    const key2 = chart.setSeries({ ...BTC_1M, symbol: "ETH/USD" });
    clock.set((T0 + 120) * 1000 + 25_000);
    chart.pushTicks(key2, [{ ts: (T0 + 120) * 1000 + 18_000, p: 250, seq: 1 }]);
    chart.mergeHistory(key2, {
      bars: [{ t: T0 + 120, o: 200, h: 210, l: 195, c: 205, v: Number.NaN }],
      asOf: (T0 + 120) * 1000 + 20_000,
      cutoff: (T0 + 120) * 1000 + 20_000,
    });
    chart.dispatch({ kind: "hover", x: chart.layout().plot.w - 50, y: 100 });
    expect(ch!.bar!.c).toBe(205); // tick ts 18s <= explicit cutoff 20s -> snapshot close wins
    expect(ch!.bar!.h).toBe(250); // tick high still participates in range

    chart.destroy();
  });

  it("classifies bars client-side as final vs snapshot via bucketEnd <= asOf", () => {
    const { host } = createTestHost((T0 + 90) * 1000);
    const chart = createHeadlessChart(host);
    const key = chart.setSeries(BTC_1M);

    // Bucket T0 ends at T0 + 60 <= asOf (T0 + 90) -> final!
    // Bucket T0 + 60 ends at T0 + 120 > asOf (T0 + 90) -> snapshot!
    chart.mergeHistory(key, {
      bars: [
        { t: T0, o: 100, h: 102, l: 99, c: 101, v: Number.NaN },
        { t: T0 + 60, o: 101, h: 103, l: 100, c: 102, v: Number.NaN },
      ],
      asOf: (T0 + 90) * 1000,
    });

    // Late tick inside T0 (already final) MUST NOT alter OHLC, whereas tick inside T0+60 (snapshot) DOES!
    chart.pushTicks(key, [
      { ts: T0 * 1000 + 30_000, p: 999, seq: 1 },
      { ts: (T0 + 60) * 1000 + 45_000, p: 115, seq: 2 },
    ]);

    const events: CrosshairEvent[] = [];
    chart.on("crosshair", (e) => events.push(e));
    const plotW = chart.layout().plot.w;
    // Slot 1 (T0+60) is at x = plotW - 5*10; slot 0 (T0) is at x = plotW - 6*10
    chart.dispatch({ kind: "hover", x: plotW - 60, y: 100 });
    chart.dispatch({ kind: "hover", x: plotW - 50, y: 100 });

    expect(events[0]!.bar!.c).toBe(101);
    expect(events[0]!.bar!.h).toBe(102); // final ignored tick price 999, though REVISED flag is set!
    expect(events[0]!.revision).not.toBeNull();

    expect(events[1]!.bar!.c).toBe(115); // snapshot updated by tick
    expect(events[1]!.revision).toBeNull();

    chart.destroy();
  });

  it("rejects stale keys on 1m -> 5m -> 1m without mutating active 1m store (AC-LIVE-08)", () => {
    const { host } = createTestHost(T0 * 1000 + 600_000);
    const chart = createHeadlessChart(host);

    const key1 = chart.setSeries(BTC_1M);
    const bars1m = makeBars(T0, 10, 60, 100);
    chart.mergeHistory(key1, {
      bars: bars1m,
      asOf: (T0 + 600) * 1000,
    });
    const d1Before = chart.digest(key1, T0, T0 + 9 * 60);
    expect(d1Before).not.toBeNull();

    const key2 = chart.setTimeframe("5m");
    expect(key2).not.toBe(key1);

    const key3 = chart.setTimeframe("1m");
    expect(key3).not.toBe(key1);
    expect(key3).not.toBe(key2);

    const digestBefore = chart.digest(key3, T0, T0 + 9 * 60);
    expect(digestBefore!.hash).toBe(d1Before!.hash);

    // Delayed responses arrive for stale keys key1 and key2
    chart.mergeHistory(key1, {
      bars: [{ t: T0, o: 999, h: 999, l: 999, c: 999, v: Number.NaN }],
      asOf: (T0 + 700) * 1000,
    });
    chart.pushTicks(key2, [{ ts: (T0 + 600) * 1000, p: 888, seq: 1 }]);
    chart.pushBars(key1, [{ bar: { t: T0 + 60, o: 777, h: 777, l: 777, c: 777, v: Number.NaN }, authority: "final" }]);
    const cancelStalePending = chart.markPending(key2, T0, T0 + 300);
    cancelStalePending();

    expect(chart.digest(key1, T0, T0 + 9 * 60)).toBeNull();
    expect(chart.digest(key2, T0, T0 + 9 * 60)).toBeNull();
    expect(chart.digest(key3, T0, T0 + 9 * 60)).toEqual({
      ...digestBefore!,
      key: key3,
    });
    expect(chart.stats().staleDropped).toBe(4);

    chart.destroy();
  });

  it("clears pending ranges via returned cancel handle and automatically on mergeHistory coverage", () => {
    const { host } = createTestHost((T0 + 600) * 1000);
    const chart = createHeadlessChart(host);
    const key = chart.setSeries(BTC_1M);
    const bars = [
      ...makeBars(T0, 3, 60, 100),
      ...makeBars(T0 + 6 * 60, 4, 60, 102),
    ];
    chart.replaceHistory(key, bars);

    const statuses: StatusEvent[] = [];
    chart.on("status", (s) => statuses.push(s));

    // Pending range [T0+3*60, T0+5*60] cancelled manually (e.g. fetch abort)
    const clearPending = chart.markPending(key, T0 + 3 * 60, T0 + 5 * 60);
    expect(statuses.at(-1)?.pendingRepairs).toBe(1);

    let ch: CrosshairEvent | null = null;
    chart.on("crosshair", (e) => {
      ch = e;
    });
    // Slot 4 = T0 + 4*60; lastSlot = 9, rightSlot = 14 -> slot 4 is at plotW - 10*10
    const plotW = chart.layout().plot.w;
    chart.dispatch({ kind: "hover", x: plotW - 100, y: 100 });
    expect(ch!.pending).toBe(true);
    expect(ch!.gap).toEqual({ from: T0 + 3 * 60, to: T0 + 5 * 60, kind: "pending" });

    clearPending();
    clearPending(); // idempotent!
    expect(statuses.at(-1)?.pendingRepairs).toBe(0);
    chart.dispatch({ kind: "hover", x: plotW - 100, y: 100 });
    expect(ch!.pending).toBe(false);
    expect(ch!.gap).toEqual({ from: T0 + 3 * 60, to: T0 + 5 * 60, kind: "missing" });

    // Now mark pending again and let mergeHistory coverage clear it automatically
    const clear2 = chart.markPending(key, T0 + 3 * 60, T0 + 5 * 60);
    expect(statuses.at(-1)?.pendingRepairs).toBe(1);

    chart.mergeHistory(key, {
      bars: [],
      asOf: (T0 + 600) * 1000,
      coverage: { from: T0 + 3 * 60, to: T0 + 5 * 60 },
      absentMeans: "unknown",
    });
    expect(statuses.at(-1)?.pendingRepairs).toBe(0);
    clear2(); // safe no-op in finally block

    chart.dispatch({ kind: "hover", x: plotW - 100, y: 100 });
    expect(ch!.gap).toEqual({ from: T0 + 3 * 60, to: T0 + 5 * 60, kind: "absent-in-source" });

    chart.destroy();
  });

  it("emits reset cleanly on replaceHistory(key, [])", () => {
    const { host, scheduler } = createTestHost((T0 + 600) * 1000);
    const chart = createHeadlessChart(host);
    const key = chart.setSeries(BTC_1M);
    chart.replaceHistory(key, makeBars(T0, 10, 60, 100));
    scheduler.flushFrames();

    const painted: { scene: Scene; dirty: { base: boolean; overlay: boolean } }[] = [];
    chart.onPaint((scene, dirty) => painted.push({ scene, dirty }));
    const statsEvents = [];
    chart.on("stats", (s) => statsEvents.push(s));
    const vpEvents = [];
    chart.on("viewport", (v) => vpEvents.push(v));

    chart.replaceHistory(key, []);
    scheduler.flushFrames();

    expect(statsEvents.length).toBeGreaterThanOrEqual(1);
    expect(vpEvents.length).toBeGreaterThanOrEqual(1);
    expect(painted.length).toBeGreaterThanOrEqual(1);
    const candles = painted.at(-1)!.scene.layers.base!.filter((p) => p.op === "candles");
    expect(candles).toHaveLength(0);
    expect(chart.a11ySummary()).toContain("last none");

    chart.destroy();
  });

  it("keeps transport health and per-symbol quote freshness separate, and heartbeats never reset quoteAgeMs (AC-UX-02)", () => {
    const { host, scheduler } = createTestHost(T0 * 1000);
    const chart = createHeadlessChart(host);
    const statuses: StatusEvent[] = [];
    chart.on("status", (s) => statuses.push(s));

    const key = chart.setSeries(BTC_1M);
    chart.setTransportState("live");
    chart.setSourceStatus({ simulated: true, marketOpen: true });
    chart.pushTicks(key, [{ ts: T0 * 1000, p: 50_000, seq: 1 }]);
    scheduler.flushFrames();

    expect(statuses.at(-1)).toMatchObject({
      transport: "live",
      freshness: "fresh",
      simulated: true,
    });

    // Advance 65s with NO ticks -> freshness becomes "stale", transport stays "live"!
    scheduler.advance(65_000);
    const staleStatus = statuses.at(-1)!;
    expect(staleStatus.transport).toBe("live");
    expect(staleStatus.freshness).toBe("stale");

    // Repeated transport / source heartbeat updates NEVER reset quoteAgeMs or clear stale!
    chart.setTransportState("live");
    chart.setSourceStatus({ simulated: true });
    scheduler.flushFrames();

    const s = chart.renderNow();
    const texts = s.layers.overlay!.filter((p): p is Extract<Primitive, { op: "text" }> => p.op === "text").map((p) => p.text);
    expect(texts).toContain("Simulated");
    expect(texts).toContain("Live");
    expect(texts.some((t) => /^Stale · 65s$/.test(t))).toBe(true);

    const staleLines = s.layers.overlay!.filter(
      (p): p is Extract<Primitive, { op: "line" }> => p.op === "line" && p.stroke === DARK_THEME.warning,
    );
    expect(staleLines.some((l) => l.dash?.[0] === 5 && l.dash?.[1] === 4)).toBe(true);

    // Also test Market closed & Reconnecting/Resyncing badges
    chart.setSourceStatus({ marketOpen: false });
    chart.setTransportState("reconnecting");
    const s2 = chart.renderNow();
    const texts2 = s2.layers.overlay!.filter((p): p is Extract<Primitive, { op: "text" }> => p.op === "text").map((p) => p.text);
    expect(texts2).toContain("Reconnecting");
    expect(texts2).toContain("Market closed");

    chart.destroy();
  });

  it("computes digest with expectedSlots, missingSlots, revised, conflicts, and flags-sensitive hash", () => {
    const { host } = createTestHost((T0 + 600) * 1000);
    const chart = createHeadlessChart(host);
    const key = chart.setSeries(BTC_1M);

    // 4 bars in [T0, T0 + 4*60] (5 expected slots -> 1 missing slot at T0+120)
    chart.pushTicks(key, [{ ts: T0 * 1000 + 5_000, p: 95, seq: 1 }]); // will make T0 revised!
    chart.mergeHistory(key, {
      bars: [
        { t: T0, o: 100, h: 101, l: 99, c: 100.5, v: Number.NaN },
        { t: T0 + 60, o: 100.5, h: 102, l: 100, c: 101, v: Number.NaN },
        { t: T0 + 180, o: 101, h: 103, l: 100, c: 102, v: Number.NaN },
        { t: T0 + 240, o: 102, h: 104, l: 101, c: 103, v: Number.NaN },
      ],
      asOf: (T0 + 600) * 1000,
    });
    // Conflicting final on T0+60
    chart.pushBars(key, [
      {
        bar: { t: T0 + 60, o: 100.5, h: 102.5, l: 100, c: 101.2, v: Number.NaN },
        authority: "final",
        asOf: (T0 + 610) * 1000,
      },
    ]);

    const d: ChartDigest | null = chart.digest(key, T0 + 12, T0 + 240 + 30);
    expect(d).not.toBeNull();
    expect(d!.from).toBe(T0);
    expect(d!.to).toBe(T0 + 240);
    expect(d!.expectedSlots).toBe(5);
    expect(d!.bars).toBe(4);
    expect(d!.missingSlots).toBe(1);
    expect(d!.revised).toBe(1);
    expect(d!.conflicts).toBe(1);
    expect(d!.hash).toMatch(/^[0-9a-f]{8}$/);

    // Verify flags change the hash compared to an unflagged identical OHLC series
    const chartClean = createHeadlessChart(host);
    const kClean = chartClean.setSeries(BTC_1M);
    chartClean.replaceHistory(kClean, [
      { t: T0, o: 100, h: 101, l: 99, c: 100.5, v: Number.NaN },
      { t: T0 + 60, o: 100.5, h: 102.5, l: 100, c: 101.2, v: Number.NaN },
      { t: T0 + 180, o: 101, h: 103, l: 100, c: 102, v: Number.NaN },
      { t: T0 + 240, o: 102, h: 104, l: 101, c: 103, v: Number.NaN },
    ]);
    const dClean = chartClean.digest(kClean, T0, T0 + 240);
    expect(dClean!.hash).not.toBe(d!.hash);

    expect(chart.digest("wrong" as typeof key, T0, T0 + 240)).toBeNull();
    chart.destroy();
    expect(chart.digest(key, T0, T0 + 240)).toBeNull();
    chartClean.destroy();
  });

  it("produces 0 layout width changes across 1,000 alternating ticks (AC-SCALE-04)", () => {
    const { host, clock, scheduler } = createTestHost(T0 * 1000 + 60_000);
    const chart = createHeadlessChart(host);
    const key = chart.setSeries(BTC_1M);
    chart.replaceHistory(key, makeBars(T0, 20, 60, 48_400));
    chart.renderNow();

    const initialAxisW = chart.layout().priceAxis.w;
    let widthChanges = 0;

    for (let i = 0; i < 1000; i++) {
      clock.advance(1000);
      const p = i % 2 === 0 ? 48_399.9 : 48_400.1;
      chart.pushTicks(key, [{ ts: clock.now(), p, seq: i + 1 }]);
      scheduler.flushFrames();
      if (chart.layout().priceAxis.w !== initialAxisW) {
        widthChanges++;
      }
    }

    expect(widthChanges).toBe(0);
    chart.destroy();
  });

  it("renders all 4 GapKinds distinctly, revised bar card, hollow-up style, and σ ruler without probability", () => {
    const { host, clock } = createTestHost((T0 + 60 * 60) * 1000);
    const chart = createHeadlessChart(host, { candleStyle: "hollow-up", integrityOverlay: true });
    const key = chart.setSeries(AAPL_1M); // hasVolume: true

    // Build 40 bars with gaps:
    // slots 0..34 present, 35..36 missing, 37..38 pending, 39..40 absent-in-source, 41..42 no-trades, 43..45 present!
    const cal = chart;
    void cal;
    const baseBars = makeBars(T0, 35, 60, 150, true);
    const tailBars = makeBars(T0 + 43 * 60, 3, 60, 155, true);

    // Add a live tick on slot 43 BEFORE mergeHistory so slot 43 is REVISED!
    chart.pushTicks(key, [{ ts: (T0 + 43 * 60) * 1000 + 5_000, p: 140, seq: 1 }]);

    chart.mergeHistory(key, {
      bars: baseBars,
      asOf: (T0 + 60 * 60) * 1000,
      coverage: { from: T0, to: T0 + 34 * 60 },
      absentMeans: "unknown",
    });
    chart.mergeHistory(key, {
      bars: [],
      asOf: (T0 + 60 * 60) * 1000,
      coverage: { from: T0 + 39 * 60, to: T0 + 40 * 60 },
      absentMeans: "unknown",
    });
    chart.mergeHistory(key, {
      bars: [],
      asOf: (T0 + 60 * 60) * 1000,
      coverage: { from: T0 + 41 * 60, to: T0 + 42 * 60 },
      absentMeans: "no-trades",
    });
    chart.mergeHistory(key, {
      bars: tailBars,
      asOf: (T0 + 60 * 60) * 1000,
      coverage: { from: T0 + 43 * 60, to: T0 + 45 * 60 },
      absentMeans: "unknown",
    });
    chart.markPending(key, T0 + 37 * 60, T0 + 38 * 60);

    // Note: AAPL us-equity session starts at 09:30 NY; let's use BTC_1M (24x7) for exact slot arithmetic at T0!
    // Wait: let's assert AAPL volume pane first, then switch to 24x7 BTC_1M with volume for exact gap assertions.
    const aaplScene = chart.renderNow();
    expect(chart.layout().volumePane).not.toBeNull();
    const aaplCandles = aaplScene.layers.base!.find((p): p is Extract<Primitive, { op: "candles" }> => p.op === "candles");
    expect(aaplCandles?.hollowUp).toBe(true);

    // Now test all 4 GapKinds & Revised bar card & Ruler on 24x7 with volume:
    const k24 = chart.setSeries({ ...BTC_1M, hasVolume: true });
    clock.set((T0 + 60 * 60) * 1000);

    chart.pushTicks(k24, [{ ts: (T0 + 43 * 60) * 1000 + 5_000, p: 130, seq: 1 }]);
    chart.mergeHistory(k24, {
      bars: makeBars(T0, 35, 60, 150, true),
      asOf: (T0 + 60 * 60) * 1000,
      coverage: { from: T0, to: T0 + 34 * 60 },
      absentMeans: "unknown",
    });
    chart.mergeHistory(k24, {
      bars: [],
      asOf: (T0 + 60 * 60) * 1000,
      coverage: { from: T0 + 39 * 60, to: T0 + 40 * 60 },
      absentMeans: "unknown",
    });
    chart.mergeHistory(k24, {
      bars: [],
      asOf: (T0 + 60 * 60) * 1000,
      coverage: { from: T0 + 41 * 60, to: T0 + 42 * 60 },
      absentMeans: "no-trades",
    });
    chart.mergeHistory(k24, {
      bars: makeBars(T0 + 43 * 60, 3, 60, 155, true),
      asOf: (T0 + 60 * 60) * 1000,
      coverage: { from: T0 + 43 * 60, to: T0 + 45 * 60 },
      absentMeans: "unknown",
    });
    chart.markPending(k24, T0 + 37 * 60, T0 + 38 * 60);

    const sBase = chart.renderNow();
    const base = sBase.layers.base!;
    const hatches = base.filter((p): p is Extract<Primitive, { op: "hatch" }> => p.op === "hatch");
    // 3 distinct hatch strokes/spacings: missing (warning, 7), pending (accent, 5), absent-in-source (gapHatch, 9)
    expect(hatches.some((h) => h.stroke === DARK_THEME.warning && h.spacing === 7)).toBe(true);
    expect(hatches.some((h) => h.stroke === DARK_THEME.accent && h.spacing === 5)).toBe(true);
    expect(hatches.some((h) => h.stroke === DARK_THEME.gapHatch && h.spacing === 9)).toBe(true);
    // 4th gap kind: no-trades horizontal muted tick lines (width 1.5, stroke textFaint)
    const noTradeLines = base.filter(
      (p): p is Extract<Primitive, { op: "line" }> =>
        p.op === "line" && p.stroke === DARK_THEME.textFaint && p.width === 1.5 && p.y1 === p.y2,
    );
    expect(noTradeLines.length).toBeGreaterThanOrEqual(2);

    // Revision marker present
    const revMarkers = base.filter(
      (p): p is Extract<Primitive, { op: "rect" }> => p.op === "rect" && p.fill === DARK_THEME.revision,
    );
    expect(revMarkers.length).toBeGreaterThanOrEqual(1);

    // Hover the revised bar (slot 43, last slot is 45, rightSlot = 50 -> slot 43 is at plotW - 7*10)
    const plotW = chart.layout().plot.w;
    chart.dispatch({ kind: "hover", x: plotW - 70, y: 120 });
    const sRevHover = chart.renderNow();
    // Base layer should be reused when only hover happened!
    expect(sRevHover.layers.base).toBe(sBase.layers.base);

    const overlayTexts = sRevHover.layers.overlay!
      .filter((p): p is Extract<Primitive, { op: "text" }> => p.op === "text")
      .map((p) => p.text);
    expect(overlayTexts.some((t) => t.startsWith("▲") || t.startsWith("▼"))).toBe(true);
    expect(overlayTexts).toContain("Revised bar");
    expect(overlayTexts).toContain("Live-built");
    expect(overlayTexts).toContain("Final");

    // Hover a gap slot (slot 38 pending, x = plotW - 12*10)
    chart.dispatch({ kind: "hover", x: plotW - 120, y: 120 });
    const sGapHover = chart.renderNow();
    const gapTexts = sGapHover.layers.overlay!
      .filter((p): p is Extract<Primitive, { op: "text" }> => p.op === "text")
      .map((p) => p.text);
    expect(gapTexts.some((t) => t.includes("backfilling"))).toBe(true);

    // D2 σ ruler: drag from slot 33 (x = plotW - 170) to slot 45 (x = plotW - 50)
    chart.startRuler(plotW - 170, 100);
    chart.updateRuler(plotW - 50, 100);
    const meas = chart.finishRuler();
    expect(meas).not.toBeNull();
    expect(meas!.status).toBe("ok");
    expect(meas!.bars).toBe(12);
    expect("probability" in meas!).toBe(false);

    const sRuler = chart.renderNow();
    const rulerTexts = sRuler.layers.overlay!
      .filter((p): p is Extract<Primitive, { op: "text" }> => p.op === "text")
      .map((p) => p.text);
    expect(rulerTexts.some((t) => t.includes("σ") && !t.toLowerCase().includes("prob"))).toBe(true);
    expect(sRuler.layers.overlay!.some((p) => p.op === "line" && p.stroke === DARK_THEME.accent)).toBe(true);

    chart.destroy();
  });

  it("keeps anchor time within ±1 slot on setTimeframe('5m') both before and after history arrives (AC-SCALE-03)", () => {
    const { host } = createTestHost((T0 + 200 * 60) * 1000);
    const chart = createHeadlessChart(host);
    const k1 = chart.setSeries(BTC_1M);
    const bars1m = makeBars(T0, 200, 60, 100);
    chart.replaceHistory(k1, bars1m);
    chart.renderNow();

    // Hover at an anchor bar around 100 minutes in (rightSlot = 199 + 5 = 204; slot 100 is offscreen left,
    // so pan left first, then hover at x = 300).
    chart.dispatch({ kind: "panBy", dx: 600, dy: 0 });
    chart.renderNow();

    let anchorTime: number | null = null;
    chart.on("crosshair", (e) => {
      anchorTime = e.time;
    });
    const anchorX = 320;
    chart.dispatch({ kind: "hover", x: anchorX, y: 150 });
    expect(anchorTime).not.toBeNull();

    // Switch to 5m!
    const k2 = chart.setTimeframe("5m");
    chart.renderNow();

    // Verify immediately via hover at same anchorX (before 5m history lands!)
    let immediate5mTime: number | null = null;
    chart.on("crosshair", (e) => {
      immediate5mTime = e.time;
    });
    chart.dispatch({ kind: "hover", x: anchorX, y: 150 });
    expect(Math.abs(immediate5mTime! - anchorTime!)).toBeLessThanOrEqual(300);

    // Load 5m history: pending anchor must STILL hold within ±1 slot (<= 300s)!
    const bars5m = makeBars(T0, 40, 300, 100);
    chart.mergeHistory(k2, {
      bars: bars5m,
      asOf: (T0 + 200 * 60) * 1000,
    });
    chart.renderNow();

    let afterHistory5mTime: number | null = null;
    chart.on("crosshair", (e) => {
      afterHistory5mTime = e.time;
    });
    chart.dispatch({ kind: "hover", x: anchorX, y: 150 });
    expect(Math.abs(afterHistory5mTime! - anchorTime!)).toBeLessThanOrEqual(300);

    chart.destroy();
  });

  it("keeps scene work bounded by viewport width across 500 vs 5,000 bars (AC-HYG-02) and builds 2,000 visible bars within budget", () => {
    const { host } = createTestHost((T0 + 6000 * 60) * 1000);
    const bars5000 = makeBars(T0, 5000, 60, 100);
    const bars500 = bars5000.slice(-500);

    const chart500 = createHeadlessChart(host);
    const k500 = chart500.setSeries(BTC_1M);
    chart500.replaceHistory(k500, bars500);
    const scene500 = chart500.renderNow();

    const chart5000 = createHeadlessChart(host);
    const k5000 = chart5000.setSeries(BTC_1M);
    chart5000.replaceHistory(k5000, bars5000);
    const scene5000 = chart5000.renderNow();

    const c500 = scene500.layers.base!.find((p): p is Extract<Primitive, { op: "candles" }> => p.op === "candles")!;
    const c5000 = scene5000.layers.base!.find((p): p is Extract<Primitive, { op: "candles" }> => p.op === "candles")!;

    expect(c500.x.length).toBeLessThan(120);
    expect(c5000.x.length).toBe(c500.x.length);
    expect(scene5000.layers.base!.length).toBe(scene500.layers.base!.length);

    // Also verify a11ySummary has aggregates only, never raw bar dumps
    const summary = chart5000.a11ySummary();
    expect(summary).toContain("BTC/USD 1m");
    expect(summary.length).toBeLessThan(200);

    // Smoke check that 2,000 visible bars build quickly (AC-PERF-02).
    // The strict budget (base mean <= 4 ms, overlay <= 1 ms) is gated by
    // `npm run bench`, which warms up and averages 40 builds. A single cold
    // wall-clock sample here also timed JIT warm-up and any GC pause, and
    // flaked on shared CI runners (29.6 ms once). So: warm up, force a dirty
    // base layer before every timed build, and assert on the median.
    chart5000.resize(4200, 600);
    chart5000.dispatch({ kind: "zoomAt", x: 4000, factor: 0.2 }); // barSpacing = 2
    chart5000.goLive();
    const wideScene = chart5000.renderNow(); // warm-up build
    const wideCandles = wideScene.layers.base!.find((p): p is Extract<Primitive, { op: "candles" }> => p.op === "candles")!;
    expect(wideCandles.x.length).toBeGreaterThanOrEqual(2000);

    const samplesMs: number[] = [];
    let previousBase = wideScene.layers.base;
    for (let i = 0; i < 9; i++) {
      // A tick in the live bucket dirties the base layer, so each timed
      // renderNow() is a real rebuild, not a reuse of the cached layer.
      chart5000.pushTicks(k5000, [{ ts: (T0 + 6000 * 60) * 1000 + i * 100, p: 100 + (i % 2), seq: i + 1 }]);
      const tStart = performance.now();
      const scene = chart5000.renderNow();
      samplesMs.push(performance.now() - tStart);
      expect(scene.layers.base).not.toBe(previousBase);
      previousBase = scene.layers.base;
    }
    samplesMs.sort((a, b) => a - b);
    const medianMs = samplesMs[Math.floor(samplesMs.length / 2)]!;
    expect(medianMs).toBeLessThan(20);

    chart500.destroy();
    chart5000.destroy();
  });

  it("emits late-ticks repair, supports percent mode zero-line, and throws RangeError on invalid timeframe", () => {
    const { host, clock } = createTestHost((T0 + 200 * 60) * 1000);
    const chart = createHeadlessChart(host, { priceMode: "percent" });

    expect(() => chart.setSeries({ ...BTC_1M, timeframe: "bogus" })).toThrow(RangeError);

    const needs: NeedDataEvent[] = [];
    chart.on("needData", (e) => needs.push(e));
    const key = chart.setSeries(BTC_1M);
    expect(() => chart.setTimeframe("0m")).toThrow(RangeError);

    // Load 20 bars so retainBuckets = 8 leaves early bars outside tick horizon
    chart.replaceHistory(key, makeBars(T0, 20, 60, 100));
    const sPct = chart.renderNow();
    const strongLines = sPct.layers.base!.filter(
      (p): p is Extract<Primitive, { op: "line" }> => p.op === "line" && p.stroke === DARK_THEME.gridStrong,
    );
    expect(strongLines.length).toBeGreaterThanOrEqual(1);

    // Late tick inside compacted older bucket triggers needData("late-ticks")
    clock.set((T0 + 25 * 60) * 1000);
    chart.pushTicks(key, [{ ts: T0 * 1000 + 10_000, p: 99, seq: 1 }]);
    expect(needs.some((n) => n.reason === "late-ticks" && n.from === T0 && n.to === T0)).toBe(true);
    expect(chart.stats().ticksLateDropped).toBe(1);

    chart.destroy();
  });

  it("coalesces multiple mutations per frame and never contracts autoscale while following live without pan/zoom", () => {
    const { host, clock, scheduler } = createTestHost((T0 + 600) * 1000);
    const chart = createHeadlessChart(host);
    const key = chart.setSeries(BTC_1M);
    chart.replaceHistory(key, [
      { t: T0, o: 100, h: 120, l: 80, c: 100, v: Number.NaN },
      { t: T0 + 60, o: 100, h: 105, l: 95, c: 102, v: Number.NaN },
    ]);
    scheduler.flushFrames();

    let paints = 0;
    chart.onPaint(() => {
      paints++;
    });

    // 50 ticks in one frame coalesce into 1 paint
    for (let i = 0; i < 50; i++) {
      clock.advance(10);
      chart.pushTicks(key, [{ ts: clock.now(), p: 100 + (i % 3), seq: i + 1 }]);
    }
    scheduler.flushFrames();
    expect(paints).toBe(1);

    // Check price range does NOT contract even as we append new narrower live bars while followLive is true
    const beforeRangeTop = chart.scene().layers.base!.find(
      (p): p is Extract<Primitive, { op: "text" }> => p.op === "text" && p.x > chart.layout().plot.w,
    );
    const labelsBefore = chart.scene().layers.base!
      .filter((p): p is Extract<Primitive, { op: "text" }> => p.op === "text" && p.x > chart.layout().plot.w)
      .map((p) => Number(p.text));
    void beforeRangeTop;

    for (let m = 2; m < 12; m++) {
      const ts = (T0 + m * 60) * 1000 + 1_000;
      clock.set(ts);
      chart.pushTicks(key, [{ ts, p: 101, seq: 100 + m }]);
    }
    scheduler.flushFrames();
    const labelsAfterLive = chart.scene().layers.base!
      .filter((p): p is Extract<Primitive, { op: "text" }> => p.op === "text" && p.x > chart.layout().plot.w)
      .map((p) => Number(p.text));
    expect(labelsAfterLive).toEqual(labelsBefore);

    // Panning contracts autoscale to the narrower visible bars
    chart.dispatch({ kind: "panBy", dx: -40, dy: 0 });
    scheduler.flushFrames();
    // Explicit panBy contracts when T0 scrolled off left edge:
    chart.dispatch({ kind: "panBy", dx: -200, dy: 0 });
    scheduler.flushFrames();
    expect(chart.scene().layers.base).toBeDefined();

    chart.destroy();
  });

  it("enforces pixel-crisp alignment helpers and light theme support", () => {
    expect(computeCandleBodyWidth(2)).toBe(1);
    expect(computeCandleBodyWidth(10)).toBe(7);
    expect(computeCandleBodyWidth(80)).toBe(28);

    // Half-pixel alignment at DPR 1 and DPR 2
    expect(snapToDeviceHalfPixel(100, 1)).toBe(100.5);
    expect(snapToDeviceHalfPixel(100, 2) * 2).toBe(200.5);
    expect(snapToDeviceHalfPixel(100.4, 2) * 2).toBe(200.5);
    expect(snapToDeviceHalfPixel(100.6, 2) * 2).toBe(201.5);

    const { host } = createTestHost((T0 + 600) * 1000);
    const chart = createHeadlessChart(host, { theme: "light" });
    const key = chart.setSeries(BTC_1M);
    chart.replaceHistory(key, makeBars(T0, 10, 60, 100));
    const s = chart.renderNow();
    const bg = s.layers.base![0] as Extract<Primitive, { op: "rect" }>;
    expect(bg.fill).toBe(LIGHT_THEME.background);
    chart.destroy();
  });

  it("buildScene reuses clean layers by reference when dimensions match", () => {
    const layout = computeLayout(800, 500, 60, false);
    const { host } = createTestHost((T0 + 600) * 1000);
    const chart = createHeadlessChart(host);
    const key = chart.setSeries(BTC_1M);
    chart.replaceHistory(key, makeBars(T0, 20, 60, 100));
    const s1 = chart.renderNow();
    chart.dispatch({ kind: "hover", x: 500, y: 200 });
    const s2 = chart.renderNow();
    expect(s2.layers.base).toBe(s1.layers.base);
    expect(s2.layers.overlay).not.toBe(s1.layers.overlay);

    // Direct buildScene layer reuse test
    const emptyRes: Scene = buildScene({
      width: 800,
      height: 500,
      layout,
      theme: DARK_THEME,
      candleStyle: "solid",
      integrityOverlay: true,
      store: {
        revision: 0,
        length: 0,
        stats: chart.stats(),
        setHistory: () => ({ revision: 0, touched: null, appended: false, reset: true, needsRepair: [] }),
        mergeBars: () => ({ revision: 0, touched: null, appended: false, reset: false, needsRepair: [] }),
        applyTicks: () => ({ revision: 0, touched: null, appended: false, reset: false, needsRepair: [] }),
        countStale: () => {},
        indexOf: () => -1,
        floorIndex: () => -1,
        at: () => undefined,
        first: () => undefined,
        last: () => undefined,
        slice: () => [],
        revisionDetail: () => null,
        digest: () => ({ from: 0, to: 0, count: 0, revised: 0, conflicts: 0, hash: "00000000" }),
      },
      calendar: {
        id: "24x7",
        slotOf: (t) => Math.floor(t / 60),
        timeOf: (k) => k * 60,
        slotAtOrAfter: (t) => Math.floor(t / 60),
        isSessionBreak: () => false,
      },
      timeframe: parseTimeframe("1m"),
      priceFormat: { precision: 2, minMove: 0.01 },
      hasVolume: false,
      timeScale: {
        calendar: {
          id: "24x7",
          slotOf: (t) => Math.floor(t / 60),
          timeOf: (k) => k * 60,
          slotAtOrAfter: (t) => Math.floor(t / 60),
          isSessionBreak: () => false,
        },
        barSpacing: 10,
        rightSlot: 10,
        width: layout.plot.w,
        slotToX: (sl) => layout.plot.w - (10 - sl) * 10,
        xToSlot: (x) => 10 - (layout.plot.w - x) / 10,
        visibleSlots: () => ({ from: -65, to: 11 }),
      },
      priceScale: {
        mode: "linear",
        min: 90,
        max: 110,
        height: layout.plot.h,
        base: 100,
        priceToY: (p) => layout.plot.h - ((p - 90) / 20) * layout.plot.h,
        yToPrice: (y) => 90 + ((layout.plot.h - y) / layout.plot.h) * 20,
      },
      timeTicks: [],
      priceTicks: [],
      viewport: {
        rightSlot: 10,
        barSpacing: 10,
        followLive: true,
        rightOffsetSlots: 5,
        priceMode: "linear",
        priceRange: null,
      },
      inspect: null,
      crosshair: null,
      ruler: null,
      gaps: [] as readonly GapRange[],
      status: {
        key: null,
        transport: "idle",
        freshness: "quiet",
        quoteAgeMs: null,
        simulated: false,
        pendingRepairs: 0,
      },
      latestExpectedSlot: 10,
      nowMs: T0 * 1000,
      timeZone: "UTC",
      timeZones: host.timeZones,
      dirtyLayers: { base: false, overlay: true },
      previousScene: s1,
    });
    expect(emptyRes.layers.base).toBe(s1.layers.base);
    chart.destroy();
  });

  it("destroy() emits destroy once, leaves scheduler.pending === 0, and makes all methods safe no-ops (AC-API-04)", () => {
    const { host, scheduler } = createTestHost((T0 + 600) * 1000);
    const chart: HeadlessChart = createHeadlessChart(host);

    let destroyCount = 0;
    chart.on("destroy", (ev: ChartEvents["destroy"]) => {
      if (ev.reason === "destroy") destroyCount++;
      // Re-entrant destroy must not loop or fire twice
      chart.destroy();
    });

    const key = chart.setSeries(BTC_1M);
    chart.replaceHistory(key, makeBars(T0, 30, 60, 100));
    chart.dispatch({ kind: "fling", vx: 0.5 }); // schedules fling timer
    chart.pushTicks(key, [{ ts: (T0 + 1800) * 1000, p: 105, seq: 1 }]); // schedules rAF + 1s timer
    expect(scheduler.pending).toBeGreaterThan(0);

    chart.destroy();
    chart.destroy(); // idempotent

    expect(destroyCount).toBe(1);
    expect(scheduler.pending).toBe(0);

    // Every method after destroy is a safe no-op and schedules nothing
    expect(chart.setSeries(BTC_1M)).toBe("");
    expect(chart.setTimeframe("5m")).toBe("");
    chart.replaceHistory(key, []);
    chart.mergeHistory(key, { bars: [], asOf: 0 });
    chart.pushTicks(key, [{ ts: 1000, p: 1 }]);
    chart.pushBars(key, []);
    chart.setTransportState("live");
    chart.setSourceStatus({ simulated: true, marketOpen: true });
    const unsubPending = chart.markPending(key, T0, T0 + 60);
    unsubPending();
    expect(chart.digest(key, T0, T0 + 60)).toBeNull();
    chart.setOptions({ theme: "light" });
    chart.resize(400, 300);
    chart.goLive();
    chart.fitAll();
    const unsubEvent = chart.on("status", () => {});
    unsubEvent();
    const unsubPaint = chart.onPaint(() => {});
    unsubPaint();
    chart.dispatch({ kind: "panBy", dx: 10, dy: 0 });
    chart.startRuler(10, 10);
    chart.updateRuler(20, 20);
    expect(chart.finishRuler()).toBeNull();
    chart.clearRuler();
    expect(chart.a11ySummary()).toBe("");
    expect(chart.scene()).toBeDefined();
    expect(chart.renderNow()).toBeDefined();
    expect(chart.layout()).toBeDefined();
    expect(chart.stats()).toBeDefined();
    expect(scheduler.pending).toBe(0);
  });
});
