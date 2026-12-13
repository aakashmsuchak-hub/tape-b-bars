/**
 * Time axis scale, display-zone date decomposition, label formatter and
 * DST-aware tick generator (WS2).
 *
 * Pure ES2022: no Intl, no Date, no DOM. Time zone offsets arrive via the
 * injected TimeZoneResolver (ADR 0006).
 */
import type { FontSpec, TextMeasurer } from "../scene/displayList.js";
import {
  type CalendarDateTime,
  daysFromCivil,
  decomposeInZone,
  decomposeUtc,
} from "../time/calendar.js";
import { alignTime, nominalSeconds, type Timeframe } from "../time/timeframe.js";
import type { AxisTick, SlotCalendar, TimeScale, TimeZoneResolver } from "./contracts.js";

export type { CalendarDateTime };
export { daysFromCivil, decomposeInZone, decomposeUtc };

export const TIME_TICK_WEIGHT = {
  SECOND: 0,
  MINUTE: 1,
  HOUR: 2,
  DAY: 3,
  MONTH: 4,
  YEAR: 5,
} as const;

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const DAY_SEC = 86_400;
const TICK_CLEARANCE_PX = 12;

function cleanZero(n: number): number {
  return n === 0 ? 0 : n;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function isDateKeyedTimeframe(tf: Timeframe): boolean {
  return tf.unit === "d" || tf.unit === "w" || tf.unit === "M";
}

export function createTimeScale(
  calendar: SlotCalendar,
  barSpacing: number,
  rightSlot: number,
  width: number,
): TimeScale {
  const safeSpacing = Number.isFinite(barSpacing) && barSpacing > 0 ? barSpacing : 1;
  const safeWidth = Number.isFinite(width) && width >= 0 ? width : 0;
  const safeRight = Number.isFinite(rightSlot) ? rightSlot : 0;

  const slotToX = (slot: number): number => cleanZero(safeWidth - (safeRight - slot) * safeSpacing);
  const xToSlot = (x: number): number => cleanZero(safeRight - (safeWidth - x) / safeSpacing);
  const visibleSlots = (): { readonly from: number; readonly to: number } => ({
    from: cleanZero(Math.floor(xToSlot(0)) - 1),
    to: cleanZero(Math.ceil(xToSlot(safeWidth)) + 1),
  });

  return {
    calendar,
    barSpacing: safeSpacing,
    rightSlot: safeRight,
    width: safeWidth,
    slotToX,
    xToSlot,
    visibleSlots,
  };
}

/**
 * Format a Unix-seconds timestamp for a time-axis tick label.
 * Day-and-longer bars are keyed by session date at 00:00 UTC (no timezone shift).
 */
export function formatTimeLabel(
  tSec: number,
  tf: Timeframe,
  timeZone: string,
  resolver: TimeZoneResolver,
  weight: number,
): string {
  if (!Number.isFinite(tSec)) return "";
  const dt = isDateKeyedTimeframe(tf)
    ? decomposeUtc(tSec)
    : decomposeInZone(tSec, timeZone, resolver);
  const monthName = MONTH_NAMES[dt.month - 1] ?? "";

  if (weight >= TIME_TICK_WEIGHT.YEAR) return String(dt.year);
  if (weight >= TIME_TICK_WEIGHT.MONTH) return monthName;
  if (weight >= TIME_TICK_WEIGHT.DAY) return `${monthName} ${dt.day}`;
  if (tf.unit === "M") return monthName;
  if (tf.unit === "d" || tf.unit === "w") return `${monthName} ${dt.day}`;
  if (tf.unit === "s" && (dt.second !== 0 || weight < TIME_TICK_WEIGHT.MINUTE)) {
    return `${pad2(dt.hour)}:${pad2(dt.minute)}:${pad2(dt.second)}`;
  }
  return `${pad2(dt.hour)}:${pad2(dt.minute)}`;
}

type TickInterval =
  | { readonly kind: "sec"; readonly step: number; readonly nominalSec: number }
  | { readonly kind: "min"; readonly step: number; readonly nominalSec: number }
  | { readonly kind: "hour"; readonly step: number; readonly nominalSec: number }
  | { readonly kind: "day"; readonly step: number; readonly nominalSec: number }
  | { readonly kind: "week"; readonly step: number; readonly nominalSec: number }
  | { readonly kind: "month"; readonly step: number; readonly nominalSec: number }
  | { readonly kind: "year"; readonly step: number; readonly nominalSec: number };

const NICE_INTERVALS: readonly TickInterval[] = [
  { kind: "sec", step: 1, nominalSec: 1 },
  { kind: "sec", step: 2, nominalSec: 2 },
  { kind: "sec", step: 5, nominalSec: 5 },
  { kind: "sec", step: 10, nominalSec: 10 },
  { kind: "sec", step: 15, nominalSec: 15 },
  { kind: "sec", step: 30, nominalSec: 30 },
  { kind: "min", step: 1, nominalSec: 60 },
  { kind: "min", step: 2, nominalSec: 120 },
  { kind: "min", step: 5, nominalSec: 300 },
  { kind: "min", step: 10, nominalSec: 600 },
  { kind: "min", step: 15, nominalSec: 900 },
  { kind: "min", step: 30, nominalSec: 1800 },
  { kind: "hour", step: 1, nominalSec: 3600 },
  { kind: "hour", step: 2, nominalSec: 7200 },
  { kind: "hour", step: 4, nominalSec: 14_400 },
  { kind: "hour", step: 6, nominalSec: 21_600 },
  { kind: "hour", step: 12, nominalSec: 43_200 },
  { kind: "day", step: 1, nominalSec: DAY_SEC },
  { kind: "week", step: 1, nominalSec: 7 * DAY_SEC },
  { kind: "month", step: 1, nominalSec: 30 * DAY_SEC },
  { kind: "month", step: 3, nominalSec: 90 * DAY_SEC },
  { kind: "month", step: 6, nominalSec: 180 * DAY_SEC },
  { kind: "year", step: 1, nominalSec: 365 * DAY_SEC },
  { kind: "year", step: 2, nominalSec: 730 * DAY_SEC },
  { kind: "year", step: 5, nominalSec: 1825 * DAY_SEC },
  { kind: "year", step: 10, nominalSec: 3650 * DAY_SEC },
];

/**
 * Resolve local wall-clock `(year, month, day, hour, minute, second)` in `timeZone`
 * to UTC timestamp(s). Returns `[]` if skipped by spring-forward DST, `[t]` normally,
 * or `[t1, t2]` during a fall-back repeated hour.
 */
function resolveLocalWallTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
  resolver: TimeZoneResolver,
): number[] {
  const naiveUtc = daysFromCivil(year, month, day) * DAY_SEC + hour * 3600 + minute * 60 + second;
  const off1 = resolver.offsetSeconds(timeZone, naiveUtc);
  const g1 = naiveUtc - off1;
  const off2 = resolver.offsetSeconds(timeZone, g1);
  const cand = naiveUtc - off2;
  const dt = decomposeInZone(cand, timeZone, resolver);
  if (
    dt.year !== year ||
    dt.month !== month ||
    dt.day !== day ||
    dt.hour !== hour ||
    dt.minute !== minute ||
    dt.second !== second
  ) {
    return [];
  }
  const out = [cand];
  // Check for fall-back duplicate occurrence one hour later.
  const candLate = cand + 3600;
  const offLate = resolver.offsetSeconds(timeZone, candLate);
  if (offLate !== off2) {
    const dtLate = decomposeInZone(candLate, timeZone, resolver);
    if (
      dtLate.year === year &&
      dtLate.month === month &&
      dtLate.day === day &&
      dtLate.hour === hour &&
      dtLate.minute === minute &&
      dtLate.second === second
    ) {
      out.push(candLate);
    }
  }
  return out;
}

interface CandidateTick {
  readonly key: number;
  readonly pos: number;
  readonly label: string;
  readonly weight: number;
}

function boundaryWeightForDate(month: number, day: number): number {
  if (month === 1 && day === 1) return TIME_TICK_WEIGHT.YEAR;
  if (day === 1) return TIME_TICK_WEIGHT.MONTH;
  return TIME_TICK_WEIGHT.DAY;
}

function pickInterval(
  tf: Timeframe,
  scale: TimeScale,
  avgWallSecPerSlot: number,
  targetSpacingPx: number,
): TickInterval {
  const tfNominal = nominalSeconds(tf);
  const isDateKeyed = isDateKeyedTimeframe(tf);
  for (const cand of NICE_INTERVALS) {
    if (cand.nominalSec < tfNominal) continue;
    if (isDateKeyed && cand.nominalSec < DAY_SEC) continue;
    const isSubDay = cand.kind === "sec" || cand.kind === "min" || cand.kind === "hour";
    const secPerSlot = isSubDay ? tfNominal : avgWallSecPerSlot;
    const estPx = (cand.nominalSec / secPerSlot) * scale.barSpacing;
    if (estPx >= targetSpacingPx) return cand;
  }
  return NICE_INTERVALS[NICE_INTERVALS.length - 1]!;
}

/**
 * Generate non-overlapping, calendar-boundary time axis ticks for `scale`.
 */
export function generateTimeTicks(
  scale: TimeScale,
  tf: Timeframe,
  timeZone: string,
  resolver: TimeZoneResolver,
  textMeasurer: TextMeasurer,
  font: FontSpec,
): AxisTick[] {
  if (
    !Number.isFinite(scale.width) ||
    !Number.isFinite(scale.barSpacing) ||
    !Number.isFinite(scale.rightSlot) ||
    scale.width <= 0 ||
    scale.barSpacing <= 0
  ) {
    return [];
  }

  const { from, to } = scale.visibleSlots();
  if (to < from) return [];

  const cal = scale.calendar;
  const tStart = cal.timeOf(from);
  const tEnd = cal.timeOf(to);
  if (tEnd < tStart) return [];

  const tfNominal = nominalSeconds(tf);
  const spanSlots = Math.max(1, to - from);
  const avgWallSecPerSlot = Math.max(1, (tEnd - tStart) / spanSlots);

  const wTime = tf.unit === "s" ? textMeasurer.measure("00:00:00", font) : textMeasurer.measure("00:00", font);
  const wDate = textMeasurer.measure("Dec 28", font);
  const wYear = textMeasurer.measure("2026", font);
  const sampleW = isDateKeyedTimeframe(tf)
    ? tf.unit === "M"
      ? wYear
      : wDate
    : Math.max(wTime, wDate);
  const targetSpacingPx = sampleW + TICK_CLEARANCE_PX + 8;

  const interval = pickInterval(tf, scale, avgWallSecPerSlot, targetSpacingPx);
  const isDateKeyed = isDateKeyedTimeframe(tf);
  const candidateMap = new Map<number, CandidateTick>();

  const addCandidate = (key: number, pos: number, tForLabel: number, weight: number): void => {
    if (pos < 0 || pos > scale.width || !Number.isFinite(pos)) return;
    const prev = candidateMap.get(key);
    if (prev !== undefined && prev.weight >= weight) return;
    const label = formatTimeLabel(tForLabel, tf, timeZone, resolver, weight);
    candidateMap.set(key, { key, pos: cleanZero(pos), label, weight });
  };

  const mapTimeToSlot = (tSec: number, isDayBoundary: boolean): { slot: number; labelT: number } | null => {
    if (isDateKeyed) {
      const slot = cal.slotAtOrAfter(tSec);
      const barOpen = cal.timeOf(slot);
      if (tf.unit === "d" && tf.n === 1) {
        return { slot, labelT: barOpen };
      }
      if (tf.unit === "M") {
        return { slot, labelT: barOpen };
      }
      // Weekly or multi-day bar: place at slot open whose bar contains or opens at tSec.
      return { slot, labelT: barOpen };
    }

    if (cal.id === "24x7") {
      const aligned = alignTime(tSec, tf);
      const baseSlot = cal.slotOf(aligned);
      const frac = (tSec - aligned) / tfNominal;
      return { slot: baseSlot + frac, labelT: tSec };
    }

    // Compressed intraday calendar (24x5, us-equity):
    const slot = cal.slotAtOrAfter(tSec);
    const barOpen = cal.timeOf(slot);
    if (barOpen <= tSec && tSec < barOpen + tfNominal) {
      return { slot: slot + (tSec - barOpen) / tfNominal, labelT: tSec };
    }
    if (isDayBoundary) {
      return { slot, labelT: barOpen };
    }
    return null;
  };

  const startDt = isDateKeyed ? decomposeUtc(tStart) : decomposeInZone(tStart, timeZone, resolver);
  const endDt = isDateKeyed ? decomposeUtc(tEnd) : decomposeInZone(tEnd, timeZone, resolver);
  const startDay = daysFromCivil(startDt.year, startDt.month, startDt.day) - 1;
  const endDay = daysFromCivil(endDt.year, endDt.month, endDt.day) + 1;

  if (interval.kind === "sec" || interval.kind === "min" || interval.kind === "hour") {
    const stepSec = interval.nominalSec;
    const maxDays = Math.min(endDay, startDay + 400);
    for (let d = startDay; d <= maxDays; d++) {
      const dt = decomposeUtc(d * DAY_SEC);
      const dayWeight = boundaryWeightForDate(dt.month, dt.day);
      for (let off = 0; off < DAY_SEC; off += stepSec) {
        const h = Math.floor(off / 3600);
        const m = Math.floor((off % 3600) / 60);
        const s = off % 60;
        const isMidnight = off === 0;
        const weight = isMidnight
          ? dayWeight
          : m === 0 && s === 0
            ? TIME_TICK_WEIGHT.HOUR
            : s === 0
              ? TIME_TICK_WEIGHT.MINUTE
              : TIME_TICK_WEIGHT.SECOND;

        const instants = resolveLocalWallTime(dt.year, dt.month, dt.day, h, m, s, timeZone, resolver);
        for (const tSec of instants) {
          const mapped = mapTimeToSlot(tSec, isMidnight);
          if (mapped === null) continue;
          const pos = scale.slotToX(mapped.slot);
          const key = Math.round(mapped.slot * 1e6);
          addCandidate(key, pos, mapped.labelT, weight);
        }
      }
    }
  } else if (interval.kind === "day") {
    const maxDays = Math.min(endDay, startDay + 4000);
    for (let d = startDay; d <= maxDays; d++) {
      const dt = decomposeUtc(d * DAY_SEC);
      const weight = boundaryWeightForDate(dt.month, dt.day);
      const instants = isDateKeyed
        ? [d * DAY_SEC]
        : resolveLocalWallTime(dt.year, dt.month, dt.day, 0, 0, 0, timeZone, resolver);
      for (const tSec of instants) {
        const mapped = mapTimeToSlot(tSec, true);
        if (mapped === null) continue;
        const pos = scale.slotToX(mapped.slot);
        addCandidate(mapped.slot, pos, mapped.labelT, weight);
      }
    }
  } else if (interval.kind === "week") {
    const maxDays = Math.min(endDay, startDay + 20_000);
    for (let d = startDay; d <= maxDays; d++) {
      const dt = decomposeUtc(d * DAY_SEC);
      const isFirstOfMonth = dt.day === 1;
      const isMonday = dt.weekday === 1;
      if (!isMonday && !isFirstOfMonth) continue;
      const weight = isFirstOfMonth ? boundaryWeightForDate(dt.month, dt.day) : TIME_TICK_WEIGHT.DAY;
      const instants = isDateKeyed
        ? [d * DAY_SEC]
        : resolveLocalWallTime(dt.year, dt.month, dt.day, 0, 0, 0, timeZone, resolver);
      for (const tSec of instants) {
        const mapped = mapTimeToSlot(tSec, true);
        if (mapped === null) continue;
        const pos = scale.slotToX(mapped.slot);
        addCandidate(mapped.slot, pos, mapped.labelT, weight);
      }
    }
  } else if (interval.kind === "month") {
    const startMonthIdx = startDt.year * 12 + (startDt.month - 1) - 1;
    const endMonthIdx = endDt.year * 12 + (endDt.month - 1) + 1;
    for (let mi = startMonthIdx; mi <= endMonthIdx; mi++) {
      const year = Math.floor(mi / 12);
      const month = ((mi % 12) + 12) % 12 + 1;
      const isYear = month === 1;
      if (!isYear && (month - 1) % interval.step !== 0) continue;
      const weight = isYear ? TIME_TICK_WEIGHT.YEAR : TIME_TICK_WEIGHT.MONTH;
      const instants = isDateKeyed
        ? [daysFromCivil(year, month, 1) * DAY_SEC]
        : resolveLocalWallTime(year, month, 1, 0, 0, 0, timeZone, resolver);
      for (const tSec of instants) {
        const mapped = mapTimeToSlot(tSec, true);
        if (mapped === null) continue;
        const pos = scale.slotToX(mapped.slot);
        addCandidate(mapped.slot, pos, mapped.labelT, weight);
      }
    }
  } else {
    // Year intervals
    const startY = startDt.year - 1;
    const endY = endDt.year + 1;
    for (let y = startY; y <= endY; y++) {
      if (((y % interval.step) + interval.step) % interval.step !== 0) continue;
      const instants = isDateKeyed
        ? [daysFromCivil(y, 1, 1) * DAY_SEC]
        : resolveLocalWallTime(y, 1, 1, 0, 0, 0, timeZone, resolver);
      for (const tSec of instants) {
        const mapped = mapTimeToSlot(tSec, true);
        if (mapped === null) continue;
        const pos = scale.slotToX(mapped.slot);
        addCandidate(mapped.slot, pos, mapped.labelT, TIME_TICK_WEIGHT.YEAR);
      }
    }
  }

  // Weight-preserving collision filter: higher-weight boundary ticks win.
  const sorted = [...candidateMap.values()].sort((a, b) => b.weight - a.weight || a.pos - b.pos);
  const accepted: { pos: number; label: string; weight: number; width: number }[] = [];

  for (const c of sorted) {
    const w = textMeasurer.measure(c.label, font);
    let collides = false;
    for (const a of accepted) {
      if (Math.abs(c.pos - a.pos) < Math.max(w, a.width) + TICK_CLEARANCE_PX) {
        collides = true;
        break;
      }
    }
    if (!collides) {
      accepted.push({ pos: c.pos, label: c.label, weight: c.weight, width: w });
    }
  }

  accepted.sort((a, b) => a.pos - b.pos);
  return accepted.map(({ pos, label, weight }) => ({ pos, label, weight }));
}
