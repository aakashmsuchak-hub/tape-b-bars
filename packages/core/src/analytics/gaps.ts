/**
 * Gap detection and classification (WS8, D1).
 *
 * Compares expected calendar slots against the store, active backfill ranges,
 * and source coverage records to classify empty slots into the four GapKind
 * categories and coalesce consecutive integer slots of the same kind.
 */
import type { SlotCalendar } from "../scale/contracts.js";
import type { SeriesStore } from "../series/store.js";
import type { GapKind, GapRange } from "../types.js";

export interface CoverageRecord {
  readonly from: number;
  readonly to: number;
  readonly absentMeans: "unknown" | "no-trades";
}

export interface TimeRange {
  readonly from: number;
  readonly to: number;
}

function firstSlotAtOrAfterTime(calendar: SlotCalendar, tSec: number): number {
  const s = calendar.slotAtOrAfter(tSec);
  if (!Number.isFinite(s)) return s;
  return calendar.timeOf(s) < tSec ? s + 1 : s;
}

function classifyGapSlot(
  t: number,
  coverage: readonly CoverageRecord[],
  pending: readonly TimeRange[],
): GapKind {
  for (const p of pending) {
    if (t >= p.from && t <= p.to) return "pending";
  }
  let sawUnknown = false;
  for (const c of coverage) {
    if (t >= c.from && t <= c.to) {
      if (c.absentMeans === "no-trades") return "no-trades";
      sawUnknown = true;
    }
  }
  return sawUnknown ? "absent-in-source" : "missing";
}

export function computeGapRanges(
  store: SeriesStore,
  calendar: SlotCalendar,
  fromSlot: number,
  toSlot: number,
  coverage: readonly CoverageRecord[],
  pending: readonly TimeRange[],
  latestExpectedSlot?: number,
): GapRange[] {
  const effectiveTo = latestExpectedSlot !== undefined ? Math.min(toSlot, latestExpectedSlot) : toSlot;
  if (!Number.isFinite(fromSlot) || !Number.isFinite(effectiveTo) || fromSlot > effectiveTo) {
    return [];
  }

  let minKnownSlot = Infinity;
  const firstBar = store.first();
  if (firstBar !== undefined) {
    const firstBarSlot = calendar.slotOf(firstBar.t);
    if (Number.isFinite(firstBarSlot) && firstBarSlot < minKnownSlot) {
      minKnownSlot = firstBarSlot;
    }
  }
  for (const c of coverage) {
    if (!Number.isFinite(c.from) || !Number.isFinite(c.to) || c.from > c.to) continue;
    const s = firstSlotAtOrAfterTime(calendar, c.from);
    if (Number.isFinite(s) && calendar.timeOf(s) <= c.to && s < minKnownSlot) {
      minKnownSlot = s;
    }
  }
  for (const p of pending) {
    if (!Number.isFinite(p.from) || !Number.isFinite(p.to) || p.from > p.to) continue;
    const s = firstSlotAtOrAfterTime(calendar, p.from);
    if (Number.isFinite(s) && calendar.timeOf(s) <= p.to && s < minKnownSlot) {
      minKnownSlot = s;
    }
  }

  if (!Number.isFinite(minKnownSlot)) return [];

  const effectiveFrom = Math.max(Math.ceil(fromSlot), minKnownSlot);
  const endSlot = Math.floor(effectiveTo);
  if (effectiveFrom > endSlot) return [];

  const out: GapRange[] = [];
  let runStart = 0;
  let runEnd = 0;
  let runKind: GapKind | null = null;

  const flush = () => {
    if (runKind !== null) {
      out.push({
        from: calendar.timeOf(runStart),
        to: calendar.timeOf(runEnd),
        kind: runKind,
      });
      runKind = null;
    }
  };

  for (let k = effectiveFrom; k <= endSlot; k++) {
    const t = calendar.timeOf(k);
    if (store.indexOf(t) >= 0) {
      flush();
      continue;
    }
    const kind = classifyGapSlot(t, coverage, pending);
    if (kind === runKind && k === runEnd + 1) {
      runEnd = k;
    } else {
      flush();
      runStart = k;
      runEnd = k;
      runKind = kind;
    }
  }
  flush();

  return out;
}

export function findGapAtTime(gaps: readonly GapRange[], t: number): GapRange | null {
  if (!Number.isFinite(t)) return null;
  for (const g of gaps) {
    if (t >= g.from && t <= g.to) {
      return g;
    }
  }
  return null;
}
