/**
 * Scale contracts (WS2 implements). Kept as interfaces so the scene builder,
 * state reducer and tests can be written against them in parallel.
 *
 * The time axis is SLOT-BASED (ADR 0002): every bucket the session calendar
 * says SHOULD exist gets a slot, whether or not data arrived for it.
 *   - Closed-market time (nights, weekends, holidays) has no slots → compressed.
 *   - A missing bucket inside a session keeps its slot → a visible, labelled gap.
 *   - Future buckets have slots → whitespace for the live edge and projections.
 * Slot index is a float on the axis: slot k spans [k - 0.5, k + 0.5) with its
 * bar centred on k.
 */

/** Maps bucket-open times to integer slots and back, for one timeframe and session. */
export interface SlotCalendar {
  readonly id: string;
  /** Slot of the bucket opening at aligned time `t`. Defined for any in-session bucket, past or future. */
  slotOf(t: number): number;
  /** Bucket-open time of slot `k` (k integer). */
  timeOf(k: number): number;
  /** Slot whose bucket contains instant `tSec`, or the next in-session slot if `tSec` is outside a session. */
  slotAtOrAfter(tSec: number): number;
  /** True when slots k and k+1 are separated by closed-market time (draw a session divider). */
  isSessionBreak(k: number): boolean;
}

/** Horizontal mapping. Pure: same inputs, same outputs. */
export interface TimeScale {
  readonly calendar: SlotCalendar;
  /** Pixel width of one slot. */
  readonly barSpacing: number;
  /** Slot (float) at the right edge of the plot area. May exceed the last data slot (whitespace). */
  readonly rightSlot: number;
  /** Plot area width in CSS px. */
  readonly width: number;
  slotToX(slot: number): number;
  xToSlot(x: number): number;
  /** Inclusive integer slot range intersecting the plot, plus one slot of margin each side. */
  visibleSlots(): { readonly from: number; readonly to: number };
}

export type PriceScaleMode = "linear" | "log" | "percent";

export interface PriceScale {
  readonly mode: PriceScaleMode;
  /** Visible price range after margins. For percent mode these are prices; labels show % from `base`. */
  readonly min: number;
  readonly max: number;
  /** Plot area height in CSS px. */
  readonly height: number;
  /** Reference price for percent mode: first visible close. */
  readonly base: number;
  priceToY(price: number): number;
  yToPrice(y: number): number;
}

export interface AxisTick {
  /** Position in CSS px along the axis. */
  readonly pos: number;
  readonly label: string;
  /** Larger weight = more significant boundary (e.g. day > hour). Used for label priority and grid emphasis. */
  readonly weight: number;
}

/** Host-supplied time zone service. Web: Intl. Flutter: the `timezone` package. Core never calls Intl directly. */
export interface TimeZoneResolver {
  /** Offset from UTC in seconds at instant `tSec` for zone `tz` (e.g. "America/New_York"). */
  offsetSeconds(tz: string, tSec: number): number;
}
