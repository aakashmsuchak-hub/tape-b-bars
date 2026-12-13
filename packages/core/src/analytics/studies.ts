import type { Bar } from "../types.js";
import type { LevelMark } from "../api.js";
import type { SeriesStore } from "../series/store.js";

// All series share the bar index. Missing inputs stay missing, including warm-up.
export function average(xs: readonly number[], n: number): number[] {
  let sum = 0;
  return xs.map((x, i) => {
    sum += x;
    if (i >= n) sum -= xs[i - n]!;
    return i >= n - 1 ? sum / n : NaN;
  });
}
function ema(xs: readonly number[], n: number): number[] {
  let value = 0,
    count = 0;
  return xs.map((x) => {
    if (!Number.isFinite(x)) {
      count = value = 0;
      return NaN;
    }
    if (++count <= n) value += x / n;
    else value += (2 * (x - value)) / (n + 1);
    return count < n ? NaN : value;
  });
}
export function studies(bars: readonly Bar[]) {
  const closes = bars.map((b) => b.c);
  const fast = ema(closes, 12),
    slow = ema(closes, 26);
  const macd = fast.map((v, i) => v - slow[i]!);
  const signal = ema(macd, 9);
  const histogram = macd.map((v, i) => v - signal[i]!);
  let gain = 0,
    loss = 0;
  const rsi = closes.map((v, i) => {
    if (!i) return NaN;
    const d = v - closes[i - 1]!;
    gain = (i <= 14 ? gain : (gain * 13) / 14) + Math.max(0, d) / 14;
    loss = (i <= 14 ? loss : (loss * 13) / 14) + Math.max(0, -d) / 14;
    return i < 14 ? NaN : gain + loss === 0 ? 50 : (100 * gain) / (gain + loss);
  });
  let total = 0,
    weighted = 0,
    valid = 0;
  const weights = bars.map((b) => (b.h === b.l ? 0 : ((2 * b.c - b.l - b.h) / (b.h - b.l)) * b.v));
  const flow = bars.map((b, i) => {
    if (Number.isFinite(b.v)) {
      valid++;
      total += b.v;
      weighted += weights[i]!;
    }
    const prior = bars[i - 20];
    if (prior && Number.isFinite(prior.v)) {
      valid--;
      total -= prior.v;
      weighted -= weights[i - 20]!;
    }
    return valid === 20 && total > 0 ? weighted / total : NaN;
  });
  return { ma50: average(closes, 50), ma200: average(closes, 200), macd, signal, histogram, rsi, flow };
}
const cache = new WeakMap<SeriesStore, { revision: number; values: ReturnType<typeof studies> }>();
export function forStore(store: SeriesStore) {
  const old = cache.get(store);
  if (old?.revision === store.revision) return old.values;
  const values = studies(store.slice(0, store.length));
  cache.set(store, { revision: store.revision, values });
  return values;
}

// Confirm swing points with two completed neighbours on each side. A level
// needs two independent touches. Never extrapolate missing pivots.
export function structure(bars: readonly Bar[]): LevelMark[] {
  const last = bars.at(-1);
  if (!last || bars.length < 8) return [];
  const tolerance = (bars.reduce((s, b) => s + b.h - b.l, 0) / bars.length) * 0.27;
  const result: LevelMark[] = [];
  let best: LevelMark | undefined;
  for (const side of ["l", "h"] as const) {
    const low = side === "l";
    const pivots = bars.filter(
      (b, i) =>
        i >= 2 &&
        i + 2 < bars.length &&
        [-2, -1, 1, 2].every((j) => (low ? b.l < bars[i + j]!.l : b.h > bars[i + j]!.h)),
    );
    const levels = pivots
      .map((b) => {
        const group = pivots.filter((p) => Math.abs(b[side] - p[side]) <= tolerance);
        return { price: group.reduce((s, p) => s + p[side], 0) / group.length, group };
      })
      .filter((l) => l.group.length >= 2 && (low ? l.price < last.c : l.price > last.c))
      .sort((a, b) => Math.abs(a.price - last.c) - Math.abs(b.price - last.c));
    const level = levels[0];
    if (level)
      result.push({
        t1: level.group[0]!.t,
        t2: last.t,
        p1: level.price,
        p2: level.price,
        author: "agent",
        kind: low ? "support" : "resistance",
        evidence: level.group.map((p) => p.t),
        explanation:
          "The average of " +
          level.group.length +
          " nearby swing " +
          (low ? "lows below" : "highs above") +
          " the last completed close. Each turn has two candles on both sides.",
        label: (low ? "Support" : "Resistance") + " · " + level.group.length + " touches",
      });
    const b = pivots.at(-1);
    if (!b) continue;
    const a = pivots
      .slice(0, -1)
      .reverse()
      .find((p) => (low ? p.l < b.l : p.h > b.h));
    if (a && (!best || best.t2 < b.t))
      best = {
        kind: "trend",
        evidence: [a.t, b.t],
        explanation: low
          ? "The latest confirmed low is higher than an earlier swing low."
          : "The latest confirmed high is lower than an earlier swing high.",
        t1: a.t,
        t2: b.t,
        p1: a[side],
        p2: b[side],
        author: "agent",
        label: low ? "Rising lows" : "Falling highs",
      };
  }
  if (best) result.push(best);
  if (bars.length >= 20) {
    const recent = bars.slice(-20);
    const high = recent.reduce((a, b) => (a.h > b.h ? a : b)),
      low = recent.reduce((a, b) => (a.l < b.l ? a : b));
    for (const kind of ["high", "midpoint", "low"] as const) {
      const price = kind === "high" ? high.h : kind === "low" ? low.l : (high.h + low.l) / 2;
      result.push({
        kind,
        t1: recent[0]!.t,
        t2: last.t,
        p1: price,
        p2: price,
        evidence: kind === "midpoint" ? [high.t, low.t] : [kind === "high" ? high.t : low.t],
        author: "agent",
        label: kind === "midpoint" ? "Midpoint" : kind === "high" ? "20-bar high" : "20-bar low",
        explanation:
          kind === "midpoint"
            ? "Halfway between the high and low of the last 20 completed candles."
            : "The " + (kind === "high" ? "highest" : "lowest") + " price in the last 20 completed candles.",
      });
    }
  }
  return result;
}
