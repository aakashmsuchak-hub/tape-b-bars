/**
 * Per-bar EWMA volatility estimator (WS8, D2).
 *
 * Uses RiskMetrics-style exponentially weighted moving average of squared log
 * returns over adjacent calendar slots. Gaps contribute no return and do not
 * reset variance. A forming bar can be excluded so an open bar never inflates σ.
 */
import type { SlotCalendar } from "../scale/contracts.js";
import type { SeriesStore } from "../series/store.js";
import type { VolatilityEstimate, VolatilityOptions } from "./contracts.js";

export const DEFAULT_VOLATILITY_OPTIONS: VolatilityOptions = {
  lambda: 0.94,
  minSamples: 30,
};

/**
 * Estimate per-bar log-return volatility from completed bars at `slot <= asOfSlot`.
 * Returns `sigma = NaN` when `samples === 0`.
 */
export function estimateVolatility(
  store: SeriesStore,
  calendar: SlotCalendar,
  asOfSlot: number,
  options?: Partial<VolatilityOptions>,
  excludeFormingSlot?: number,
): VolatilityEstimate {
  const lambda = options?.lambda ?? DEFAULT_VOLATILITY_OPTIONS.lambda;
  const n = store.length;

  let variance = 0;
  let samples = 0;
  let prevSlot = Number.NaN;
  let prevClose = Number.NaN;
  let prevValid = false;

  for (let i = 0; i < n; i++) {
    const bar = store.at(i);
    if (bar === undefined) continue;

    const slot = calendar.slotOf(bar.t);
    if (slot > asOfSlot) break;

    if (excludeFormingSlot !== undefined && slot === excludeFormingSlot) {
      prevValid = false;
      continue;
    }

    const close = bar.c;
    const closeValid = Number.isFinite(close) && close > 0;

    if (prevValid && closeValid && slot === prevSlot + 1) {
      const r = Math.log(close / prevClose);
      const r2 = r * r;
      variance = samples === 0 ? r2 : lambda * variance + (1 - lambda) * r2;
      samples++;
    }

    prevSlot = slot;
    prevClose = close;
    prevValid = closeValid;
  }

  return {
    slot: asOfSlot,
    sigma: samples > 0 ? Math.sqrt(variance) : Number.NaN,
    samples,
  };
}
