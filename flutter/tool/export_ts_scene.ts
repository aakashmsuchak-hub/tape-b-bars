/**
 * Exports a scene built by the TypeScript engine (headless chart) as JSON, for the Flutter painter
 * parity test. Deterministic: fixed clock, fixed text measurer, seeded walk. Run: node flutter/tool/export_ts_scene.mjs
 */
import { createHeadlessChart } from "../../packages/core/src/headless.js";
import type { Bar, Host } from "../../packages/core/src/index.js";

const T0 = 1_797_148_800;
let s = 7;
const rnd = () => ((s = (s * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
const bars: Bar[] = [];
let p = 96_000;
for (let i = 0; i < 90; i++) {
  const o = p;
  p = p * Math.exp(0.0016 * (rnd() - 0.5) * 3.4);
  bars.push({ t: T0 + i * 60, o, h: Math.max(o, p) * 1.0003, l: Math.min(o, p) * 0.9997, c: p, v: Number.NaN });
}
const now = (T0 + 90 * 60) * 1000 + 5_000;
const host: Host = {
  clock: { now: () => now },
  scheduler: { requestFrame: () => () => {}, setTimer: () => () => {}, get pending() { return 0; } },
  text: { measure: (t, f) => t.length * f.size * 0.6 },
  timeZones: { offsetSeconds: () => 0 },
};
const chart = createHeadlessChart(host, { theme: "dark", barSpacing: 12, cone: { horizon: 16 } });
chart.resize(720, 400);
const key = chart.setSeries({ symbol: "BTC/USD", timeframe: "1m", session: "24x7", priceFormat: { precision: 2, minMove: 0.01, usd: true }, hasVolume: false });
chart.mergeHistory(key, { bars, asOf: now });
const scene = chart.renderNow();
const plain = (v: unknown): unknown =>
  v instanceof Float64Array ? Array.from(v) : Array.isArray(v) ? v.map(plain) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v;
process.stdout.write(JSON.stringify(plain(scene)));
