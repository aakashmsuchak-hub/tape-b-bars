#!/usr/bin/env node
/**
 * Performance & viewport-bounded work benchmarks (AC-PERF-02, AC-PERF-04, AC-HYG-02).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = path.join(ROOT, ".cache", "bench");

async function loadCore() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(ROOT, "packages/core/src/index.ts")],
    outfile: path.join(CACHE_DIR, "core.mjs"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
  });
  return import(pathToFileURL(path.join(CACHE_DIR, "core.mjs")).href);
}

function makeBars(count, basePrice = 94000) {
  const t0 = 1_797_000_000;
  const out = [];
  let p = basePrice;
  for (let i = 0; i < count; i++) {
    const o = p;
    const c = o + Math.sin(i * 0.25) * 18;
    p = c;
    out.push({
      t: t0 + i * 60,
      o,
      h: Math.max(o, c) + 8,
      l: Math.min(o, c) - 8,
      c,
      v: Number.NaN,
    });
  }
  return out;
}

function makeHost(nowRef) {
  return {
    clock: { now: () => nowRef.value },
    scheduler: {
      pending: 0,
      requestFrame: () => () => {},
      setTimer: () => () => {},
    },
    text: { measure: (txt, font) => txt.length * font.size * 0.6 },
    timeZones: { offsetSeconds: () => 0 },
  };
}

async function main() {
  const core = await loadCore();
  const { createHeadlessChart } = core;

  // 1. AC-PERF-02: Base layer <= 4 ms at 2,000 visible bars; overlay <= 1 ms
  const nowRef = { value: 1_797_350_000_000 };
  const chart = createHeadlessChart(makeHost(nowRef));
  chart.resize(4000, 800);
  const key = chart.setSeries({
    symbol: "BTC/USD",
    timeframe: "1m",
    priceFormat: { precision: 2, minMove: 0.01 },
    session: "24x7",
    hasVolume: false,
  });
  const bars2k = makeBars(2000);
  chart.replaceHistory(key, bars2k);
  // Fit all 2,000 bars cleanly in view (~2 px per bar at 4000px width)
  chart.fitAll();
  chart.renderNow();

  const baseTimes = [];
  for (let i = 0; i < 40; i++) {
    const last = bars2k[bars2k.length - 1];
    chart.pushTicks(key, [{ ts: nowRef.value + i * 500, p: last.c + (i % 5), seq: i + 1 }]);
    const t0 = performance.now();
    chart.renderNow();
    baseTimes.push(performance.now() - t0);
  }
  const baseMeanMs = baseTimes.reduce((a, b) => a + b, 0) / baseTimes.length;
  const baseP95Ms = [...baseTimes].sort((a, b) => a - b)[Math.floor(baseTimes.length * 0.95)];

  const overlayTimes = [];
  for (let i = 0; i < 40; i++) {
    chart.dispatch({ kind: "hover", x: 500 + i * 20, y: 300 });
    const t0 = performance.now();
    chart.renderNow();
    overlayTimes.push(performance.now() - t0);
  }
  const overlayMeanMs = overlayTimes.reduce((a, b) => a + b, 0) / overlayTimes.length;
  const overlayP95Ms = [...overlayTimes].sort((a, b) => a - b)[Math.floor(overlayTimes.length * 0.95)];
  chart.destroy();

  // 2. AC-HYG-02: Viewport-bounded work (1,000 bars vs 5,000 bars at fixed 900x500 viewport)
  const countSceneWork = (barCount) => {
    const c = createHeadlessChart(makeHost({ value: 1_797_350_000_000 }));
    c.resize(900, 500);
    const k = c.setSeries({
      symbol: "BTC/USD",
      timeframe: "1m",
      priceFormat: { precision: 2, minMove: 0.01 },
      session: "24x7",
      hasVolume: false,
    });
    c.replaceHistory(k, makeBars(barCount, 12345.67));
    const scene = c.renderNow();
    const basePrims = scene.layers.base ?? [];
    const candles = basePrims.find((p) => p.op === "candles");
    const candleCount = candles ? candles.x.length : 0;
    c.destroy();
    return { primitives: basePrims.length, candleCount };
  };

  const work1k = countSceneWork(1000);
  const work5k = countSceneWork(5000);

  // 3. AC-PERF-04: Bundle budget from dist/bundle-metrics.json
  const bundleMetricsPath = path.join(ROOT, "dist/bundle-metrics.json");
  assert(fs.existsSync(bundleMetricsPath), "Run npm run build before npm run bench");
  const bundle = JSON.parse(fs.readFileSync(bundleMetricsPath, "utf8"));

  const results = {
    baseBuild2kBars: { meanMs: Number(baseMeanMs.toFixed(3)), p95Ms: Number(baseP95Ms.toFixed(3)), budgetMs: 4 },
    overlayBuild: { meanMs: Number(overlayMeanMs.toFixed(3)), p95Ms: Number(overlayP95Ms.toFixed(3)), budgetMs: 1 },
    viewportBoundedWork: { work1k, work5k },
    bundle,
  };

  fs.mkdirSync(path.join(ROOT, "bench/results"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "bench/results/bench.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));

  assert(baseMeanMs <= 4.0, `Base build mean ${baseMeanMs.toFixed(3)}ms exceeds 4ms budget`);
  assert(overlayMeanMs <= 1.0, `Overlay build mean ${overlayMeanMs.toFixed(3)}ms exceeds 1ms budget`);
  assert.equal(work1k.candleCount, work5k.candleCount, "Visible candles must stay bounded by viewport width");
  assert(work5k.candleCount < 150, `Expected <150 visible candles at 900px, got ${work5k.candleCount}`);
  assert(bundle.withinBudget === true, "Bundle gzip size must be <= 40 KB");
}

main().catch((err) => {
  console.error("[bench] FAILED:", err);
  process.exit(1);
});
