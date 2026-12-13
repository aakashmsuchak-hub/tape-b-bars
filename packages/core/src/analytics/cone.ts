/**
 * Expected-move cone (D2, prospective half of the volatility feature).
 *
 * The σ ruler asks "was this move unusual given what was known at A?". The cone asks the forward
 * question with the same yardstick: "given the volatility observed up to the origin, how far could
 * price plausibly travel in the next n slots?". Both use `estimateVolatility` from completed bars only,
 * so a ruler reading of 1.0σ lands exactly on the 1σ band of a cone drawn from the ruler's start.
 *
 * Model, stated so the picture cannot overclaim:
 *   - Driftless lognormal: bands at P·e^{±kσ√n}. The median path is flat at the origin price.
 *     The cone shows uncertainty, never direction.
 *   - σ is per slot of the active timeframe (EWMA of adjacent-slot log returns, λ = 0.94).
 *   - n counts SLOTS from the session calendar, so a cone never spreads across closed-market time.
 */
import type { SlotCalendar } from "../scale/contracts.js";
import type { SeriesStore } from "../series/store.js";
import { alignTime, bucketEnd, type Timeframe } from "../time/timeframe.js";
import { BarFlag } from "../types.js";
import type { ConeBand, ConeProjection, VolatilityOptions } from "./contracts.js";
import { DEFAULT_VOLATILITY_OPTIONS, estimateVolatility } from "./volatility.js";

export const CONE_BAND_KS: readonly number[] = [1, 2];
export const DEFAULT_CONE_HORIZON = 20;
export const MIN_CONE_HORIZON = 2;
export const MAX_CONE_HORIZON = 500;

export function clampConeHorizon(h: number | undefined): number {
  if (h === undefined || !Number.isFinite(h)) return DEFAULT_CONE_HORIZON;
  return Math.max(MIN_CONE_HORIZON, Math.min(MAX_CONE_HORIZON, Math.round(h)));
}

/** Band prices n slots from the origin. Exported so tests and readouts share one formula. */
export function bandPrice(originPrice: number, sigmaPerBar: number, k: number, n: number, side: 1 | -1): number {
  return originPrice * Math.exp(side * k * sigmaPerBar * Math.sqrt(n));
}

/** Per-store memo. Small, because only the live cone and the ruler cone are ever active together. */
const cache = new WeakMap<SeriesStore, Map<string, ConeProjection>>();
const CACHE_LIMIT = 4;

/**
 * Project a cone from the close at `originSlot` for `horizon` slots.
 *
 * `originSlot` must hold a bar (the caller picks the last completed bar, or the ruler's start).
 * Pure apart from a per-store memo keyed by store revision, so pan and zoom never re-run the estimator.
 */
export function projectCone(
  store: SeriesStore,
  calendar: SlotCalendar,
  timeframe: Timeframe,
  originSlot: number,
  horizon: number,
  options?: Partial<VolatilityOptions>,
  excludeFormingSlot?: number,
): ConeProjection {
  // The public option is clamped to [2, 500] by clampConeHorizon; here 1 is allowed for one-bar rulers.
  const h = Number.isFinite(horizon) ? Math.max(1, Math.min(MAX_CONE_HORIZON, Math.round(horizon))) : DEFAULT_CONE_HORIZON;
  const key = `${calendar.id}|${originSlot}|${h}|${excludeFormingSlot ?? ""}|${options?.lambda ?? ""}|${options?.minSamples ?? ""}|${store.revision}`;
  let memo = cache.get(store);
  if (memo === undefined) cache.set(store, (memo = new Map()));
  const hit = memo.get(key);
  if (hit !== undefined) return hit;

  const result = computeCone(store, calendar, timeframe, originSlot, h, options, excludeFormingSlot);
  if (memo.size >= CACHE_LIMIT) memo.delete(memo.keys().next().value as string);
  memo.set(key, result);
  return result;
}

function computeCone(
  store: SeriesStore,
  calendar: SlotCalendar,
  timeframe: Timeframe,
  originSlot: number,
  horizon: number,
  options: Partial<VolatilityOptions> | undefined,
  excludeFormingSlot: number | undefined,
): ConeProjection {
  const originT = calendar.timeOf(originSlot);
  const originIdx = store.indexOf(originT);
  const origin = originIdx >= 0 ? store.at(originIdx) : undefined;
  if (origin === undefined || !(origin.c > 0)) return { status: "insufficient-data", cone: null, samples: 0 };

  const minSamples = options?.minSamples ?? DEFAULT_VOLATILITY_OPTIONS.minSamples;
  const vol = estimateVolatility(store, calendar, originSlot, options, excludeFormingSlot);
  if (vol.samples < minSamples || !Number.isFinite(vol.sigma)) {
    return { status: "insufficient-data", cone: null, samples: vol.samples };
  }
  if (vol.sigma === 0) return { status: "zero-volatility", cone: null, samples: vol.samples };

  const sigma = vol.sigma;
  const P = origin.c;
  const bands: ConeBand[] = CONE_BAND_KS.map((k) => {
    // n = 0 is the apex, so the band visibly grows out of the origin close.
    const points = new Float64Array((horizon + 1) * 3);
    for (let n = 0; n <= horizon; n++) {
      points[n * 3] = originSlot + n;
      points[n * 3 + 1] = bandPrice(P, sigma, k, n, 1);
      points[n * 3 + 2] = bandPrice(P, sigma, k, n, -1);
    }
    return { k, points };
  });

  // First COMPLETED close after the origin outside the outermost band (only possible for a pinned or
  // historical origin; the live cone starts at the last completed bar).
  const outerK = CONE_BAND_KS[CONE_BAND_KS.length - 1]!;
  let firstBreachSlot: number | null = null;
  for (let i = originIdx + 1; i < store.length; i++) {
    const bar = store.at(i)!;
    const slot = calendar.slotOf(bar.t);
    const n = slot - originSlot;
    if (n > horizon) break;
    if (slot === excludeFormingSlot) continue;
    if (bar.c > bandPrice(P, sigma, outerK, n, 1) || bar.c < bandPrice(P, sigma, outerK, n, -1)) {
      firstBreachSlot = slot;
      break;
    }
  }

  return {
    status: "ok",
    samples: vol.samples,
    cone: {
      originSlot,
      originPrice: P,
      // Deterministic: the instant the origin bar closed, not wall-clock time (core has no clock access here).
      pinnedAt: bucketEnd(origin.t, timeframe) * 1000,
      sigmaPerBar: sigma,
      bands,
      firstBreachSlot,
    },
  };
}

/**
 * The σ ruler's forming-bar rule, shared so ruler readings and cone bands stay numerically identical:
 * a last bar without a final is treated as forming and never feeds σ.
 */
export function formingSlotOf(store: SeriesStore, calendar: SlotCalendar): number | undefined {
  const last = store.last();
  return last !== undefined && (last.flags & BarFlag.FINAL) === 0 ? calendar.slotOf(last.t) : undefined;
}

/**
 * Origin of the live cone: the bar pinned by `anchorTime`, else the last completed bar. Because the
 * forming bar is skipped, the live cone re-anchors once per bar, never on every tick.
 */
export function liveConeOrigin(store: SeriesStore, calendar: SlotCalendar, timeframe: Timeframe, anchorTime?: number): number | null {
  if (anchorTime !== undefined) {
    const t = alignTime(anchorTime, timeframe);
    return store.indexOf(t) >= 0 ? calendar.slotOf(t) : null;
  }
  const n = store.length;
  if (n === 0) return null;
  const last = store.at(n - 1)!;
  if ((last.flags & BarFlag.FINAL) !== 0) return calendar.slotOf(last.t);
  const prev = n >= 2 ? store.at(n - 2) : undefined;
  return prev !== undefined ? calendar.slotOf(prev.t) : null;
}

/** Normalised cone settings from the public option; null when the cone is off. */
export function resolveConeOption(
  raw: boolean | { readonly horizon?: number; readonly anchorTime?: number; readonly withRuler?: boolean } | undefined,
): { readonly horizon: number; readonly withRuler: boolean; readonly anchorTime?: number } | null {
  if (raw === undefined || raw === false) return null;
  const o = raw === true ? {} : raw;
  return {
    horizon: clampConeHorizon(o.horizon),
    withRuler: o.withRuler ?? true,
    ...(o.anchorTime !== undefined && Number.isFinite(o.anchorTime) ? { anchorTime: o.anchorTime } : {}),
  };
}
