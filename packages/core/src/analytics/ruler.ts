/**
 * σ ruler measurement and summary formatting (WS8, D2).
 *
 * Measures a close-to-close move between two slots normalised by EWMA σ
 * estimated strictly from completed bars up to and including the start slot.
 * Never reports a tail probability (selected-sample bias).
 */
import type { SlotCalendar } from "../scale/contracts.js";
import type { SeriesStore } from "../series/store.js";
import type { MoveMeasurement, VolatilityOptions } from "./contracts.js";
import { DEFAULT_VOLATILITY_OPTIONS, estimateVolatility } from "./volatility.js";

/**
 * Look up the close at slot `s`: use the exact bar at `s` when present, falling
 * back to the most recent preceding bar (`floorIndex`) so measurements remain
 * finite when a ruler endpoint lands on a gap or right-edge whitespace.
 */
function closeAtSlot(store: SeriesStore, calendar: SlotCalendar, slot: number): number {
  const t = calendar.timeOf(slot);
  const exact = store.indexOf(t);
  if (exact >= 0) {
    const bar = store.at(exact);
    return bar !== undefined ? bar.c : Number.NaN;
  }
  const floor = store.floorIndex(t);
  if (floor >= 0) {
    const bar = store.at(floor);
    return bar !== undefined ? bar.c : Number.NaN;
  }
  return Number.NaN;
}

export function measureMove(
  store: SeriesStore,
  calendar: SlotCalendar,
  fromSlot: number,
  toSlot: number,
  options?: Partial<VolatilityOptions>,
  excludeFormingSlot?: number,
): MoveMeasurement {
  const normFrom = Math.round(fromSlot) + 0;
  const normTo = Math.round(toSlot) + 0;
  const startSlot = Math.min(normFrom, normTo);
  const endSlot = Math.max(normFrom, normTo);
  const bars = endSlot - startSlot;

  let gapSlots = 0;
  for (let k = startSlot + 1; k <= endSlot; k++) {
    if (store.indexOf(calendar.timeOf(k)) === -1) {
      gapSlots++;
    }
  }

  const fromPrice = closeAtSlot(store, calendar, startSlot);
  const toPrice = closeAtSlot(store, calendar, endSlot);
  const change = toPrice - fromPrice;
  const changePct = Number.isFinite(fromPrice) && fromPrice !== 0 ? (change / fromPrice) * 100 : Number.NaN;
  const logReturn =
    Number.isFinite(fromPrice) && Number.isFinite(toPrice) && fromPrice > 0 && toPrice > 0
      ? Math.log(toPrice / fromPrice)
      : Number.NaN;

  if (startSlot === endSlot) {
    return {
      status: "same-slot",
      fromSlot: startSlot,
      toSlot: endSlot,
      fromPrice,
      toPrice,
      bars,
      gapSlots,
      change,
      changePct,
      logReturn,
      sigmaPerBar: Number.NaN,
      zScore: Number.NaN,
    };
  }

  const minSamples = options?.minSamples ?? DEFAULT_VOLATILITY_OPTIONS.minSamples;
  const vol = estimateVolatility(store, calendar, startSlot, options, excludeFormingSlot);

  if (vol.samples < minSamples || !Number.isFinite(vol.sigma)) {
    return {
      status: "insufficient-data",
      fromSlot: startSlot,
      toSlot: endSlot,
      fromPrice,
      toPrice,
      bars,
      gapSlots,
      change,
      changePct,
      logReturn,
      sigmaPerBar: Number.NaN,
      zScore: Number.NaN,
    };
  }

  if (vol.sigma === 0) {
    return {
      status: "zero-volatility",
      fromSlot: startSlot,
      toSlot: endSlot,
      fromPrice,
      toPrice,
      bars,
      gapSlots,
      change,
      changePct,
      logReturn,
      sigmaPerBar: 0,
      zScore: Number.NaN,
    };
  }

  if (!Number.isFinite(logReturn)) {
    return {
      status: "insufficient-data",
      fromSlot: startSlot,
      toSlot: endSlot,
      fromPrice,
      toPrice,
      bars,
      gapSlots,
      change,
      changePct,
      logReturn,
      sigmaPerBar: Number.NaN,
      zScore: Number.NaN,
    };
  }

  return {
    status: "ok",
    fromSlot: startSlot,
    toSlot: endSlot,
    fromPrice,
    toPrice,
    bars,
    gapSlots,
    change,
    changePct,
    logReturn,
    sigmaPerBar: vol.sigma,
    zScore: logReturn / (vol.sigma * Math.sqrt(bars)),
  };
}

function formatGroupedSigned(value: number, precision: number, suffix = ""): string {
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  const fixed = Math.abs(value).toFixed(precision);
  const dot = fixed.indexOf(".");
  const intPart = dot >= 0 ? fixed.slice(0, dot) : fixed;
  const fracPart = dot >= 0 ? fixed.slice(dot) : "";
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const isZero = /^0(?:\.0+)?$/.test(`${grouped}${fracPart}`);
  return `${isZero ? "" : sign}${grouped}${fracPart}${suffix}`;
}

function formatZScore(zScore: number): string {
  const rounded = Math.abs(zScore).toFixed(1);
  const sign = zScore < 0 && rounded !== "0.0" ? "-" : "";
  return `${sign}${rounded}σ`;
}

export function formatRulerSummary(m: MoveMeasurement, pricePrecision = 2): string {
  const precision =
    Number.isInteger(pricePrecision) && pricePrecision >= 0 && pricePrecision <= 20
      ? pricePrecision
      : 2;

  const parts: string[] = [];
  if (Number.isFinite(m.changePct)) {
    parts.push(formatGroupedSigned(m.changePct, 2, "%"));
  }
  if (Number.isFinite(m.change)) {
    parts.push(formatGroupedSigned(m.change, precision));
  }
  parts.push(`${m.bars} ${m.bars === 1 ? "bar" : "bars"}`);

  switch (m.status) {
    case "ok":
      parts.push(Number.isFinite(m.zScore) ? formatZScore(m.zScore) : "insufficient data");
      break;
    case "insufficient-data":
      parts.push("insufficient data");
      break;
    case "zero-volatility":
      parts.push("zero volatility");
      break;
    case "same-slot":
      parts.push("same slot");
      break;
  }

  if (m.gapSlots > 0) {
    parts.push(`${m.gapSlots} ${m.gapSlots === 1 ? "gap" : "gaps"}`);
  }

  return parts.join(" · ");
}
