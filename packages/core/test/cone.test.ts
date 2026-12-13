/**
 * Expected-move cone (ADR 0016): math, consistency with the σ ruler, honesty statuses, session slots,
 * breach detection, scene output, whitespace and colour contrast.
 */
import { describe, expect, it } from "vitest";
import {
  type Bar,
  bandPrice,
  CONE_BAND_KS,
  DARK_THEME,
  estimateVolatility,
  type Host,
  LIGHT_THEME,
  measureMove,
  parseTimeframe,
  type Primitive,
  projectCone,
  ReferenceSeriesStore,
  type SeriesDescriptor,
} from "../src/index.js";
import { createHeadlessChart } from "../src/headless.js";
import { createSlotCalendar } from "../src/time/calendar.js";
import { DEFAULT_RIGHT_OFFSET } from "../src/state/reducer.js";

const T0 = 1_797_148_800;
const tf = parseTimeframe("1m");

/** Deterministic random walk with roughly 0.2% per-bar volatility. */
function walk(count: number, start = T0, p0 = 100, seed = 7, sigma = 0.002): Bar[] {
  let s = seed;
  const rnd = () => ((s = (s * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  const out: Bar[] = [];
  let p = p0;
  for (let i = 0; i < count; i++) {
    // Box-Muller from two uniforms.
    const z = Math.sqrt(-2 * Math.log(Math.max(1e-12, rnd()))) * Math.cos(2 * Math.PI * rnd());
    const o = p;
    p = p * Math.exp(sigma * z);
    out.push({ t: start + i * 60, o, h: Math.max(o, p) * 1.0005, l: Math.min(o, p) * 0.9995, c: p, v: Number.NaN });
  }
  return out;
}

function storeOf(bars: Bar[]) {
  const store = new ReferenceSeriesStore({ timeframe: tf });
  store.setHistory(bars);
  return store;
}

describe("cone projection", () => {
  const cal = createSlotCalendar("24x7", tf);

  it("draws ±kσ√n lognormal bands with a flat median (symmetric in log space, no drift)", () => {
    const store = storeOf(walk(120));
    const origin = cal.slotOf(T0 + 99 * 60);
    const p = projectCone(store, cal, tf, origin, 20);
    expect(p.status).toBe("ok");
    const cone = p.cone!;
    expect(cone.bands.map((b) => b.k)).toEqual([...CONE_BAND_KS]);
    for (const band of cone.bands) {
      expect(band.points.length).toBe(21 * 3);
      // Apex at the origin close, then strictly widening.
      expect(band.points[1]).toBeCloseTo(cone.originPrice, 12);
      expect(band.points[2]).toBeCloseTo(cone.originPrice, 12);
      for (let n = 1; n <= 20; n++) {
        const up = band.points[n * 3 + 1]!;
        const lo = band.points[n * 3 + 2]!;
        expect(band.points[n * 3]).toBe(origin + n);
        expect(up).toBeCloseTo(bandPrice(cone.originPrice, cone.sigmaPerBar, band.k, n, 1), 10);
        // Geometric mean of the edges is the origin: the median path is flat.
        expect(Math.sqrt(up * lo)).toBeCloseTo(cone.originPrice, 9);
        expect(up - lo).toBeGreaterThan(band.points[(n - 1) * 3 + 1]! - band.points[(n - 1) * 3 + 2]!);
      }
    }
  });

  it("uses exactly the σ the ruler uses, so a ruler reading of zσ sits between the matching bands", () => {
    const bars = walk(160);
    const store = storeOf(bars);
    const a = cal.slotOf(bars[80]!.t);
    for (const b of [a + 1, a + 7, a + 25, a + 60]) {
      const m = measureMove(store, cal, a, b);
      const p = projectCone(store, cal, tf, a, b - a);
      expect(m.status).toBe("ok");
      expect(p.cone!.sigmaPerBar).toBe(estimateVolatility(store, cal, a).sigma);
      expect(p.cone!.sigmaPerBar).toBe(m.sigmaPerBar);
      const n = b - a;
      const z = Math.abs(m.zScore);
      for (const k of CONE_BAND_KS) {
        const band = p.cone!.bands.find((x) => x.k === k)!;
        const inside = m.toPrice <= band.points[n * 3 + 1]! && m.toPrice >= band.points[n * 3 + 2]!;
        expect(inside).toBe(z <= k);
      }
    }
  });

  it("states why there is no cone instead of drawing a misleading one", () => {
    const short = storeOf(walk(20));
    const p = projectCone(short, cal, tf, cal.slotOf(T0 + 19 * 60), 20);
    expect(p).toMatchObject({ status: "insufficient-data", cone: null, samples: 19 });

    const flat = storeOf(Array.from({ length: 60 }, (_, i) => ({ t: T0 + i * 60, o: 5, h: 5, l: 5, c: 5, v: Number.NaN })));
    expect(projectCone(flat, cal, tf, cal.slotOf(T0 + 59 * 60), 20).status).toBe("zero-volatility");
  });

  it("never uses the forming bar for σ (same exclusion as the ruler)", () => {
    const bars = walk(100);
    const store = storeOf(bars);
    const last = cal.slotOf(bars[99]!.t);
    const before = projectCone(store, cal, tf, last - 1, 10).cone!.sigmaPerBar;
    // A violent tick in the forming bucket must not move σ of a cone anchored before it.
    store.applyTicks([{ ts: (bars[99]!.t + 60) * 1000 + 5_000, p: 160, seq: 1 }]);
    const after = projectCone(store, cal, tf, last - 1, 10, undefined, last + 1).cone!.sigmaPerBar;
    expect(after).toBe(before);
  });

  it("counts session slots, so a US equity cone skips the overnight close", () => {
    const eq = createSlotCalendar("us-equity", tf);
    // 2026-12-11 is a Friday; build bars through the 16:00 ET close (21:00 UTC).
    const closeOpen = Date.UTC(2026, 11, 11, 20, 0) / 1000; // 15:00 ET
    const bars = walk(60, closeOpen - 0, 100, 3).map((b, i) => ({ ...b, t: closeOpen + i * 60 }));
    const store = storeOf(bars);
    const origin = eq.slotOf(bars[59]!.t); // 15:59 ET, last bar of the session
    const cone = projectCone(store, eq, tf, origin, 5).cone!;
    const times = Array.from({ length: 6 }, (_, n) => eq.timeOf(cone.bands[0]!.points[n * 3]!));
    // First projected slot is Monday's 09:30 ET open, not Friday 16:00.
    expect(times[1]).toBe(Date.UTC(2026, 11, 14, 14, 30) / 1000);
    expect(times[5]! - times[1]!).toBe(4 * 60);
  });

  it("marks the first completed close outside 2σ after a pinned origin", () => {
    const bars = walk(100);
    const origin = cal.slotOf(bars[70]!.t);
    // Force a jump three bars after the origin.
    const jumped = bars.map((b, i) => (i === 73 ? { ...b, c: b.o * 1.05, h: b.o * 1.05 } : b));
    const p = projectCone(storeOf(jumped), cal, tf, origin, 20);
    expect(p.cone!.firstBreachSlot).toBe(origin + 3);
    expect(projectCone(storeOf(bars), cal, tf, origin, 2).cone!.firstBreachSlot).toBeNull();
  });
});

// ---------- headless scene ----------

function host(nowMs: number): Host {
  let pending = 0;
  return {
    clock: { now: () => nowMs },
    scheduler: {
      requestFrame: () => (pending++, () => void pending--),
      setTimer: () => (pending++, () => void pending--),
      get pending() {
        return pending;
      },
    },
    text: { measure: (s, f) => s.length * f.size * 0.6 },
    timeZones: { offsetSeconds: () => 0 },
  };
}

const BTC: SeriesDescriptor = {
  symbol: "BTC/USD",
  timeframe: "1m",
  priceFormat: { precision: 2, minMove: 0.01 },
  session: "24x7",
  hasVolume: false,
};

function chartWith(count: number, options = {}) {
  const bars = walk(count);
  const now = (bars[count - 1]!.t + 60) * 1000 + 10_000;
  const chart = createHeadlessChart(host(now), options);
  chart.resize(960, 540);
  const key = chart.setSeries(BTC);
  chart.mergeHistory(key, { bars, asOf: now });
  return chart;
}

const texts = (ps: readonly Primitive[]) => ps.flatMap((p) => (p.op === "text" ? [p.text] : []));

describe("cone scene", () => {
  it("draws nothing when the option is off", () => {
    const base = chartWith(120).renderNow().layers.base!;
    expect(base.some((p) => p.op === "area" && p.fadeTo !== undefined)).toBe(false);
    expect(texts(base).some((t) => t.includes("σ"))).toBe(false);
  });

  it("draws two fading bands, dotted 2σ and solid 1σ edges, labels and the model caption", () => {
    const chart = chartWith(120, { cone: { horizon: 24 } });
    const base = chart.renderNow().layers.base!;
    const areas = base.filter((p) => p.op === "area" && p.fadeTo !== undefined);
    expect(areas).toHaveLength(2);
    const edges = base.filter((p) => p.op === "polyline");
    expect(edges.filter((p) => p.op === "polyline" && p.dash?.length)).toHaveLength(2);
    expect(edges.filter((p) => p.op === "polyline" && !p.dash?.length)).toHaveLength(2);
    // Every cone colour comes from the neutral cone tokens, never the up/down hues.
    const coneColours = new Set(Object.values(DARK_THEME.cone));
    for (const p of [...areas, ...edges]) {
      const colour = p.op === "area" ? p.fill : p.op === "polyline" ? p.stroke : "";
      expect(coneColours.has(colour)).toBe(true);
      expect([DARK_THEME.up, DARK_THEME.down]).not.toContain(colour);
    }
    const t = texts(base);
    expect(t.some((s) => s.startsWith("+2σ"))).toBe(true);
    expect(t.some((s) => s.startsWith("−2σ"))).toBe(true);
    expect(t.some((s) => /σ [\d.]+% per bar · 24 bars · no drift assumed/.test(s))).toBe(true);
  });

  it("explains a missing cone when history is too short", () => {
    const base = chartWith(15, { cone: true }).renderNow().layers.base!;
    expect(texts(base).some((s) => s.startsWith("σ cone · needs 30 completed returns"))).toBe(true);
  });

  it("shows the whole horizon at the live edge, keeps both bands in frame, and gives the margin back when off", () => {
    const chart = chartWith(120, { cone: { horizon: 24 } });
    const lastCandleGap = () => {
      const c = chart.renderNow().layers.base!.find((p) => p.op === "candles");
      if (c?.op !== "candles") throw new Error("no candles");
      return chart.layout().plot.w - c.x[c.x.length - 1]!;
    };
    const withCone = lastCandleGap();
    const base = chart.renderNow().layers.base!;
    const t = texts(base);
    // Full horizon on screen (not "n of 24"), and 2σ labels inside the plot: autoscale includes the cone.
    expect(t.some((x) => x.includes("· 24 bars ·"))).toBe(true);
    expect(t.filter((x) => /^[+−][12]σ/.test(x))).toHaveLength(4);
    const plot = chart.layout().plot;
    const area = base.find((p) => p.op === "area" && p.fadeTo !== undefined);
    if (area?.op !== "area") throw new Error("no cone");
    expect(area.upper[area.upper.length - 2]!).toBeLessThanOrEqual(plot.x + plot.w);

    // Off: the right margin shrinks back, so the visible range ends earlier.
    chart.setOptions({ cone: false });
    const without = lastCandleGap();
    expect(without).toBeLessThan(withCone);
    // Default margin is DEFAULT_RIGHT_OFFSET slots plus half a slot; with the cone it is the horizon + 3.
    expect(withCone / without).toBeCloseTo((24 + 3) / DEFAULT_RIGHT_OFFSET, 0);
  });

  it("caps the margin for very long horizons so the chart stays a chart", () => {
    const base = chartWith(120, { cone: { horizon: 500 } }).renderNow().layers.base!;
    const caption = texts(base).find((x) => x.includes("no drift assumed"))!;
    expect(caption).toMatch(/· \d+ of 500 bars ·/);
  });

  it("draws a ruler cone from the ruler start while measuring, and none when withRuler is false", () => {
    const chart = chartWith(160, { cone: true, tool: "measure" });
    const plot = chart.layout().plot;
    chart.startRuler(plot.w * 0.35, 100);
    chart.updateRuler(plot.w * 0.55, 100);
    const overlay = chart.renderNow().layers.overlay!;
    expect(overlay.filter((p) => p.op === "area" && p.fadeTo !== undefined)).toHaveLength(2);
    chart.setOptions({ cone: { withRuler: false } });
    chart.startRuler(plot.w * 0.35, 100);
    chart.updateRuler(plot.w * 0.55, 100);
    expect(chart.renderNow().layers.overlay!.filter((p) => p.op === "area" && p.fadeTo !== undefined)).toHaveLength(0);
  });
});

describe("cone tokens", () => {
  const rgb = (c: string): [number, number, number, number] => {
    const m = /rgba?\((\d+),(\d+),(\d+)(?:,([\d.]+))?\)/.exec(c.replace(/\s/g, ""));
    if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    const n = Number.parseInt(c.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  };
  const over = (fg: string, bg: [number, number, number]): [number, number, number] => {
    const [r, g, b, a] = rgb(fg);
    return [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a)];
  };
  const lum = (c: [number, number, number]) =>
    c.map((v) => v / 255).map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)).reduce((a, s, i) => a + s * [0.2126, 0.7152, 0.0722][i]!, 0);
  const contrast = (a: [number, number, number], b: [number, number, number]) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };

  it.each([DARK_THEME, LIGHT_THEME])("$id: band edges reach 3:1 on the paper and on the band fills; labels 4.5:1", (t) => {
    const paper = rgb(t.background).slice(0, 3) as [number, number, number];
    const outer = over(t.cone.outerFill, paper);
    const inner = over(t.cone.innerFill, outer);
    expect(contrast(over(t.cone.innerEdge, paper), paper)).toBeGreaterThanOrEqual(3);
    expect(contrast(over(t.cone.outerEdge, paper), paper)).toBeGreaterThanOrEqual(3);
    expect(contrast(over(t.cone.innerEdge, inner), inner)).toBeGreaterThanOrEqual(3);
    expect(contrast(over(t.cone.outerEdge, outer), outer)).toBeGreaterThanOrEqual(3);
    expect(contrast(over(t.cone.label, paper), paper)).toBeGreaterThanOrEqual(4.5);
    // The 1σ core is visibly denser than the 2σ shoulder.
    expect(contrast(inner, outer)).toBeGreaterThan(1.1);
  });
});

describe("cone on narrow plots", () => {
  it("drops label prices and shortens the caption on phone-width plots", () => {
    const bars = walk(120);
    const now = (bars[119]!.t + 60) * 1000 + 10_000;
    const chart = createHeadlessChart(host(now), { cone: true });
    chart.resize(390, 520);
    const key = chart.setSeries(BTC);
    chart.mergeHistory(key, { bars, asOf: now });
    const t = texts(chart.renderNow().layers.base!);
    const labels = t.filter((x) => /^[+−][12]σ/.test(x));
    expect(labels.length).toBeGreaterThan(0);
    for (const l of labels) expect(l).toMatch(/^[+−][12]σ$/);
    expect(t.some((x) => /^σ [\d.]+%\/bar · no drift$/.test(x))).toBe(true);
  });
});

describe("initial candle width option", () => {
  it("starts a series at the requested bar spacing (clamped), and defaults to 10", () => {
    const bars = walk(200);
    const now = (bars[199]!.t + 60) * 1000 + 10_000;
    const widthOf = (opts: object) => {
      const chart = createHeadlessChart(host(now), opts);
      chart.resize(960, 540);
      const key = chart.setSeries(BTC);
      chart.mergeHistory(key, { bars, asOf: now });
      const c = chart.renderNow().layers.base!.find((p) => p.op === "candles");
      if (c?.op !== "candles") throw new Error("no candles");
      return { spacing: c.x[c.x.length - 1]! - c.x[c.x.length - 2]!, body: c.bodyWidth };
    };
    expect(widthOf({}).spacing).toBeCloseTo(10, 6);
    expect(widthOf({ barSpacing: 14 })).toEqual({ spacing: expect.closeTo(14, 6), body: 10 });
    expect(widthOf({ barSpacing: 500 }).spacing).toBeCloseTo(80, 6);
  });
});
