/**
 * Public chart API. Implemented by:
 *   - @tape-b-bars/canvas `createChart(container, options)`  (browser)
 *   - @tape-b-bars/core   `createHeadlessChart(host, options)` (Node tests, workers, WS4)
 *   - a future Flutter `TapeBBars` widget, method for method.
 *
 * Design rules (docs/04-api.md):
 *   - Data in, events out. The API never returns internal arrays or store references.
 *   - Every method is safe to call in any order and after destroy() (no-op, never throws).
 *   - Every subscription returns an unsubscribe function; destroy() unsubscribes all.
 *   - No method triggers a synchronous paint. Changes coalesce into the next frame.
 */
import type { Bar, BarUpdate, FeedState, GapRange, IngestStats, SeriesDescriptor, Tick } from "./types.js";
import type { PriceScaleMode } from "./scale/contracts.js";
import type { MoveMeasurement } from "./analytics/contracts.js";

/** Tape B Cloud dark ("obsidian") or light ("paper"). Tokens: scene/theme.ts, docs/brand.md. */
export type ThemeName = "dark" | "light";

export interface ChartOptions {
  readonly theme?: ThemeName;
  /**
   * "solid" (default): filled bodies, blue up and violet down.
   * "hollow-up": rising bodies drawn as outlines, a shape cue that does not depend on colour vision.
   */
  readonly candleStyle?: "solid" | "hollow-up";
  /** IANA zone for axis and crosshair labels. Default: the host's local zone. Data stays UTC. */
  readonly timeZone?: string;
  /** Wheel behaviour. "zoom": wheel zooms. "modifier": ctrl/cmd + wheel zooms, plain wheel scrolls the page (embedded default). */
  readonly wheel?: "zoom" | "modifier";
  /** Touch: let vertical swipes scroll the page ("vertical") or capture all gestures ("none"). */
  readonly touchScroll?: "vertical" | "none";
  readonly priceMode?: PriceScaleMode;
  /** Integrity overlay (gaps, revisions, staleness). Default true. */
  readonly integrityOverlay?: boolean;
  /** Accessible text summary for screen readers. Aggregates only, never raw series. Default true. */
  readonly a11ySummary?: boolean;
}

export interface CrosshairEvent {
  /** Bucket open, Unix seconds, or null when the pointer left the plot. */
  readonly time: number | null;
  readonly bar: Bar | null;
  readonly price: number | null;
  /** Why the slot is empty, when it is. */
  readonly gap: GapRange | null;
}

export interface ViewportEvent {
  /** Visible bucket-open range, Unix seconds. */
  readonly from: number;
  readonly to: number;
  readonly followLive: boolean;
}

/** Emitted when the user scrolls near the left edge of loaded data. The integrator fetches and calls prependHistory. */
export interface NeedHistoryEvent {
  readonly before: number;
  readonly suggestedCount: number;
}

export interface ChartEvents {
  crosshair: CrosshairEvent;
  viewport: ViewportEvent;
  needHistory: NeedHistoryEvent;
  /** Ruler measurement finished (σ ruler, WS8). */
  measure: MoveMeasurement;
  stats: IngestStats;
}

export type Unsubscribe = () => void;

export interface ChartApi {
  /** Describe the series. Changing symbol or timeframe clears data; see setTimeframe for anchored switching. */
  setSeries(series: SeriesDescriptor): void;
  /** Replace all data with final history bars, ascending or not; the store sorts, validates and dedupes. */
  setHistory(bars: readonly Bar[]): void;
  /** Merge an older page (or a backfill range). Viewport does not jump: the visible slots stay put. */
  prependHistory(bars: readonly Bar[], opts?: { readonly exhausted?: boolean }): void;
  /** Mark a range as covered by a history response so empty slots inside it render as confirmed-empty. */
  markCoverage(from: number, to: number): void;
  /** Live ticks. Out-of-order and duplicate ticks are safe (docs/03-data-contracts.md §4). */
  pushTicks(ticks: readonly Tick[]): void;
  /** Live or backfilled bars with explicit authority. */
  pushBars(updates: readonly BarUpdate[]): void;
  /** Tell the chart about the connection so it can show stale or reconnecting state honestly. */
  setFeedState(state: FeedState, detail?: { readonly lastEventMs?: number }): void;
  /**
   * Switch timeframe keeping the user's place: the time at the anchor (crosshair if active, else
   * the viewport centre, or the live edge when following) stays at the same x. Bars for the new
   * timeframe are supplied by the caller via setHistory, before or after this call.
   */
  setTimeframe(timeframe: string): void;
  setOptions(options: ChartOptions): void;
  /** Re-measure the container. Normally automatic (ResizeObserver); call it when embedding where observers are unavailable. */
  resize(width?: number, height?: number): void;
  /** Re-engage follow-live and scroll to the live edge. */
  goLive(): void;
  fitAll(): void;
  on<K extends keyof ChartEvents>(event: K, cb: (payload: ChartEvents[K]) => void): Unsubscribe;
  /** Release every listener, observer, timer, frame callback and canvas. Idempotent. */
  destroy(): void;
}
