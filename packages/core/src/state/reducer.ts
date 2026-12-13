/**
 * Pure viewport and interaction reducer (WS3).
 *
 * All coordinates are CSS px relative to the plot area's top-left.
 * Zero DOM, zero timers: kinetic fling is stepped purely via `stepFling`.
 */
import type { SlotCalendar } from "../scale/contracts.js";
import type { Intent, ViewportState } from "./viewport.js";

export const MIN_BAR_SPACING = 2;
export const MAX_BAR_SPACING = 80;
export const DEFAULT_BAR_SPACING = 10;
export const DEFAULT_RIGHT_OFFSET = 5;

const FLING_FRICTION_PER_MS = 0.005;
const FLING_STOP_VX = 0.01;

export interface ViewportContext {
  readonly width: number;
  readonly height: number;
  readonly firstDataSlot: number;
  readonly lastDataSlot: number;
  readonly minPrice: number;
  readonly maxPrice: number;
  readonly currentPriceRange: { readonly min: number; readonly max: number } | null;
}

function cleanZero(n: number): number {
  return n === 0 ? 0 : n;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function createInitialViewport(lastDataSlot: number, opts?: Partial<ViewportState>): ViewportState {
  const barSpacing = clamp(
    opts?.barSpacing !== undefined && Number.isFinite(opts.barSpacing) ? opts.barSpacing : DEFAULT_BAR_SPACING,
    MIN_BAR_SPACING,
    MAX_BAR_SPACING,
  );
  const rightOffsetSlots =
    opts?.rightOffsetSlots !== undefined && Number.isFinite(opts.rightOffsetSlots)
      ? opts.rightOffsetSlots
      : DEFAULT_RIGHT_OFFSET;
  const followLive = opts?.followLive ?? true;
  const rightSlot = cleanZero(
    opts?.rightSlot !== undefined && Number.isFinite(opts.rightSlot)
      ? opts.rightSlot
      : lastDataSlot + rightOffsetSlots,
  );
  const priceMode = opts?.priceMode ?? "linear";
  const priceRange = opts?.priceRange !== undefined ? opts.priceRange : null;

  return {
    rightSlot,
    barSpacing,
    followLive,
    rightOffsetSlots,
    priceMode,
    priceRange,
  };
}

export function reduceViewport(state: ViewportState, intent: Intent, ctx: ViewportContext): ViewportState {
  switch (intent.kind) {
    case "panBy": {
      if (!Number.isFinite(intent.dx) || !Number.isFinite(intent.dy)) return state;
      const newRightSlot = cleanZero(state.rightSlot - intent.dx / state.barSpacing);
      const liveEdge = ctx.lastDataSlot + state.rightOffsetSlots;
      const followLive = state.followLive && newRightSlot >= liveEdge - 0.5;

      let priceRange = state.priceRange;
      if (intent.dy !== 0 && priceRange !== null && Number.isFinite(ctx.height) && ctx.height > 0) {
        if (state.priceMode === "log" && priceRange.min > 0 && priceRange.max > priceRange.min) {
          const ratio = Math.pow(priceRange.max / priceRange.min, intent.dy / ctx.height);
          priceRange = {
            min: priceRange.min * ratio,
            max: priceRange.max * ratio,
          };
        } else if (priceRange.max > priceRange.min) {
          const dPrice = (intent.dy / ctx.height) * (priceRange.max - priceRange.min);
          priceRange = {
            min: priceRange.min + dPrice,
            max: priceRange.max + dPrice,
          };
        }
      }

      return {
        ...state,
        rightSlot: newRightSlot,
        followLive,
        priceRange,
      };
    }

    case "zoomAt": {
      if (!Number.isFinite(intent.x) || !Number.isFinite(intent.factor) || intent.factor <= 0) {
        return state;
      }
      const newSpacing = clamp(state.barSpacing * intent.factor, MIN_BAR_SPACING, MAX_BAR_SPACING);
      if (newSpacing === state.barSpacing) return state;
      const anchorSlot = state.rightSlot - (ctx.width - intent.x) / state.barSpacing;
      const newRightSlot = cleanZero(anchorSlot + (ctx.width - intent.x) / newSpacing);
      return {
        ...state,
        barSpacing: newSpacing,
        rightSlot: newRightSlot,
      };
    }

    case "scalePrice": {
      if (!Number.isFinite(intent.factor) || intent.factor <= 0) return state;
      const fallback =
        Number.isFinite(ctx.minPrice) && Number.isFinite(ctx.maxPrice) && ctx.maxPrice > ctx.minPrice
          ? { min: ctx.minPrice, max: ctx.maxPrice }
          : null;
      const baseRange = state.priceRange ?? ctx.currentPriceRange ?? fallback;
      if (baseRange === null || baseRange.max <= baseRange.min) return state;

      if (state.priceMode === "log" && baseRange.min > 0) {
        const logMin = Math.log(baseRange.min);
        const logMax = Math.log(baseRange.max);
        const logMid = (logMin + logMax) / 2;
        const logHalf = Math.max(1e-9, (logMax - logMin) / 2 / intent.factor);
        return {
          ...state,
          priceRange: {
            min: Math.exp(logMid - logHalf),
            max: Math.exp(logMid + logHalf),
          },
        };
      }

      const mid = (baseRange.min + baseRange.max) / 2;
      const half = Math.max(1e-9, (baseRange.max - baseRange.min) / 2 / intent.factor);
      return {
        ...state,
        priceRange: {
          min: mid - half,
          max: mid + half,
        },
      };
    }

    case "resetPrice":
      return state.priceRange === null ? state : { ...state, priceRange: null };

    case "goLive":
      return {
        ...state,
        followLive: true,
        rightSlot: cleanZero(ctx.lastDataSlot + state.rightOffsetSlots),
      };

    case "fitAll": {
      if (!Number.isFinite(ctx.width) || ctx.width <= 0 || ctx.lastDataSlot < ctx.firstDataSlot) {
        return state.priceRange === null ? state : { ...state, priceRange: null };
      }
      const count = ctx.lastDataSlot - ctx.firstDataSlot + 1;
      const pad = Math.max(0.5, count * 0.02);
      const newSpacing = clamp(ctx.width / (count + 2 * pad), MIN_BAR_SPACING, MAX_BAR_SPACING);
      const newRightSlot = cleanZero(ctx.lastDataSlot + 0.5 + pad);
      return {
        ...state,
        barSpacing: newSpacing,
        rightSlot: newRightSlot,
        followLive: false,
        priceRange: null,
      };
    }

    case "setPriceMode":
      return {
        ...state,
        priceMode: intent.mode,
        priceRange: null,
      };

    case "resize":
    case "hover":
    case "hoverEnd":
    case "fling":
    case "stopMotion":
      return state;
  }
}

export function advanceFollowLive(state: ViewportState, newLastDataSlot: number): ViewportState {
  if (!state.followLive || !Number.isFinite(newLastDataSlot)) return state;
  return {
    ...state,
    rightSlot: cleanZero(newLastDataSlot + state.rightOffsetSlots),
  };
}

export function compensatePrepend(state: ViewportState, deltaSlots: number): ViewportState {
  if (!Number.isFinite(deltaSlots) || deltaSlots === 0) return state;
  return {
    ...state,
    rightSlot: cleanZero(state.rightSlot + deltaSlots),
  };
}

export function anchorSwitchViewport(
  state: ViewportState,
  _fromCal: SlotCalendar,
  toCal: SlotCalendar,
  anchorTimeSec: number,
  anchorX: number,
  width: number,
): ViewportState {
  const baseSlot = toCal.slotAtOrAfter(anchorTimeSec);
  let bestSlot = baseSlot;
  let bestDist = Math.abs(toCal.timeOf(baseSlot) - anchorTimeSec);
  for (const cand of [baseSlot - 1, baseSlot + 1]) {
    const dist = Math.abs(toCal.timeOf(cand) - anchorTimeSec);
    if (dist < bestDist) {
      bestDist = dist;
      bestSlot = cand;
    }
  }
  const rightSlot = cleanZero(bestSlot + (width - anchorX) / state.barSpacing);
  return {
    ...state,
    rightSlot,
  };
}

export function stepFling(
  state: ViewportState,
  vxPxPerMs: number,
  dtMs: number,
): { readonly state: ViewportState; readonly nextVx: number; readonly active: boolean } {
  if (!Number.isFinite(vxPxPerMs) || !Number.isFinite(dtMs) || dtMs <= 0 || Math.abs(vxPxPerMs) < FLING_STOP_VX) {
    return { state, nextVx: 0, active: false };
  }
  const decay = Math.exp(-FLING_FRICTION_PER_MS * dtMs);
  const dx = (vxPxPerMs * (1 - decay)) / FLING_FRICTION_PER_MS;
  const rawNextVx = vxPxPerMs * decay;
  const active = Math.abs(rawNextVx) >= FLING_STOP_VX;
  const nextVx = active ? rawNextVx : 0;
  const newRightSlot = cleanZero(state.rightSlot - dx / state.barSpacing);
  const followLive = dx > 0 ? false : state.followLive;
  return {
    state: {
      ...state,
      rightSlot: newRightSlot,
      followLive,
    },
    nextVx,
    active,
  };
}

export function computeAutoscale(
  prevRange: { readonly min: number; readonly max: number } | null,
  dataMin: number,
  dataMax: number,
  allowContract: boolean,
  paddingFrac = 0.08,
): { readonly min: number; readonly max: number } {
  if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax) || dataMax < dataMin) {
    return prevRange !== null ? { min: prevRange.min, max: prevRange.max } : { min: 0, max: 1 };
  }
  const safePad = Number.isFinite(paddingFrac) && paddingFrac >= 0 ? paddingFrac : 0.08;
  const span = dataMax - dataMin;
  const pad = span <= 0 ? Math.max(Math.abs(dataMin) * 0.01, 1e-6) : span * safePad;
  const targetMin = dataMin - pad;
  const targetMax = dataMax + pad;

  if (!allowContract && prevRange !== null && Number.isFinite(prevRange.min) && Number.isFinite(prevRange.max)) {
    return {
      min: Math.min(prevRange.min, targetMin),
      max: Math.max(prevRange.max, targetMax),
    };
  }

  return {
    min: targetMin,
    max: targetMax,
  };
}
