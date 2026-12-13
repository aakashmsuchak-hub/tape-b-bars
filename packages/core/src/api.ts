/**
 * Public chart API. Implemented by:
 *   - @tape-b-bars/canvas `createChart(container, options)`  (browser)
 *   - @tape-b-bars/core   `createHeadlessChart(host, options)` (Node tests, workers)
 *   - a future Flutter `TapeBBars` widget, method for method.
 *
 * Design rules (docs/04-api.md):
 *   - Data in, events out. The API never returns internal arrays or store references.
 *   - Every data call names the SeriesKey it was fetched for. Data for any other key is dropped and
 *     counted (stats.staleDropped). This is what makes async history safe: a 5m response that lands
 *     after the user switched back to 1m cannot overwrite 1m bars, even though 5m times align to 1m.
 *   - Replacement is explicit (replaceHistory). Everything else merges and preserves live ticks.
 *   - Every method is safe after destroy() (no-op, never throws). Every subscription returns an unsubscribe.
 *   - No method paints synchronously. Changes coalesce into the next frame.
 */
import type { Bar, BarUpdate, FeedState, GapRange, IngestStats, SeriesDescriptor, Tick } from "./types.js";
import type { PriceScaleMode } from "./scale/contracts.js";
import type { MoveMeasurement } from "./analytics/contracts.js";
import type { RevisionDetail } from "./series/store.js";

/** Tape B Cloud dark ("obsidian") or light ("paper"). Tokens: scene/theme.ts, docs/brand.md. */
export type ThemeName = "dark" | "light";

/**
 * Opaque identity of one (symbol, timeframe, generation). A new key is minted by every setSeries and
 * setTimeframe call, even back to a previous timeframe, so responses to superseded requests are rejected.
 */
export type SeriesKey = string & { readonly __seriesKey: unique symbol };

export interface ChartLine {
  readonly t1: number;
  readonly p1: number;
  readonly t2: number;
  readonly p2: number;
  readonly author?: "agent" | "user";
  readonly label?: string;
}

export interface LevelMark extends ChartLine {
  readonly kind: "support" | "resistance" | "trend" | "high" | "low" | "midpoint";
  readonly evidence: readonly number[];
  readonly explanation: string;
}

export interface ChartOptions {
  /** Receives derived annotations only. Never mutate the chart from this callback. */
  readonly onAnalysis?: (marks: readonly LevelMark[]) => void;
  /** Optional filter for the automatic price levels. */
  readonly levelKinds?: readonly LevelMark["kind"][];
  readonly ma50?: boolean;
  readonly ma200?: boolean;
  readonly levels?: boolean;
  readonly panel?: "none" | "volume" | "macd" | "rsi" | "flow";
  readonly lines?: readonly ChartLine[];
  readonly tool?: "move" | "measure" | "trend";
  readonly onTrend?: (line: ChartLine) => void;
  readonly onReadout?: (value: {
    readonly price: number;
    readonly previous: number;
    readonly time: number;
    readonly bars: number;
    readonly hasVolume: boolean;
    readonly quoteMs: number | null;
  } | null) => void;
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
  /**
   * Candle width in CSS px when a series starts (default 10, clamped to 2–80). Applies on setSeries; the
   * user's zoom takes over after that, and timeframe switches keep the current zoom.
   */
  readonly barSpacing?: number;
  /** Accessible text summary for screen readers. Aggregates only, never raw series. Default true. */
  readonly a11ySummary?: boolean;
  /**
   * Expected-move cone, the prospective half of the volatility feature (the σ ruler is the retrospective
   * half). `true` uses defaults; `false` or omitted hides it. See ConeOptions and ADR 0016.
   */
  readonly cone?: boolean | ConeOptions;
}

/**
 * Expected-move cone settings. Bands are ±1σ and ±2σ of a driftless lognormal, from the same completed-bar
 * EWMA σ the ruler uses. The cone shows uncertainty; its median path is flat, so it never implies direction.
 */
export interface ConeOptions {
  /** Slots projected forward. Default 20, clamped to 2–500. Counts session slots, so closed markets are skipped. */
  readonly horizon?: number;
  /**
   * Pin the origin to the completed bar opening at this time (Unix seconds). Later closes are then judged
   * against the original forecast and the first close outside 2σ is marked. Omit to follow the last
   * completed bar (the cone re-anchors once per bar, never per tick).
   */
  readonly anchorTime?: number;
  /** While the measure tool is dragged, draw a cone from the ruler's start to its end. Default true. */
  readonly withRuler?: boolean;
}

/**
 * One page of history as returned by a source. The chart classifies each bar itself:
 * a bar whose bucket ends at or before `asOf` is final (revision = asOf); a bar whose bucket is
 * still open at `asOf` is a snapshot (asOf, cutoff). Callers never mark authority by hand.
 */
export interface HistoryPage {
  readonly bars: readonly Bar[];
  /** When the source produced the response, Unix ms. */
  readonly asOf: number;
  /** Latest source event the response is guaranteed to include, if the source states one. */
  readonly cutoff?: number;
  /** Closed interval of bucket opens the source answered for. Slots inside it with no bar are not "missing". */
  readonly coverage?: { readonly from: number; readonly to: number };
  /**
   * What an absent bar inside coverage means. "unknown" (default, and the honest value for Twelve Data):
   * the response omitted it. "no-trades": the source guarantees an absent bar means nothing traded.
   */
  readonly absentMeans?: "unknown" | "no-trades";
  /** True when no older data exists. */
  readonly exhausted?: boolean;
}

/** Freshness of one symbol's quotes, separate from transport health: a healthy socket can carry a stalled instrument. */
export type QuoteFreshness =
  | "fresh"
  /** No quote for longer than the series' expected interval, but within staleAfterMs. */
  | "quiet"
  | "stale"
  /** Session calendar or source says the market is closed: silence is expected. */
  | "market-closed";

export interface StatusEvent {
  readonly key: SeriesKey | null;
  /** Transport (socket) health. */
  readonly transport: FeedState;
  readonly freshness: QuoteFreshness;
  /** Age of the newest quote for this series, ms, or null if none yet. */
  readonly quoteAgeMs: number | null;
  /** Source is a simulator. Always shown; independent of transport and market state. */
  readonly simulated: boolean;
  /** Ranges with a backfill in flight. */
  readonly pendingRepairs: number;
}

export interface CrosshairEvent {
  /** Bucket open, Unix seconds, or null when the pointer left the plot. */
  readonly time: number | null;
  readonly bar: Bar | null;
  readonly price: number | null;
  /** Why the slot is empty, when it is. */
  readonly gap: GapRange | null;
  /** For a revised bar: live-built vs final OHLC, side by side. */
  readonly revision: RevisionDetail | null;
  /** A backfill covering this slot is in flight. */
  readonly pending: boolean;
}

export interface ViewportEvent {
  /** Visible bucket-open range, Unix seconds. */
  readonly from: number;
  readonly to: number;
  readonly followLive: boolean;
}

/** The chart needs data it does not have. The feed adapter (or integrator) fetches and calls mergeHistory with the same key. */
export interface NeedDataEvent {
  readonly key: SeriesKey;
  readonly series: SeriesDescriptor;
  readonly reason: "initial" | "scroll-back" | "gap" | "late-ticks" | "reconnect";
  /** Inclusive range of bucket opens to fetch, Unix seconds. */
  readonly from: number;
  readonly to: number;
}

/**
 * Fingerprint of a range for convergence checks through the public API. Two charts (or a chart and the
 * relay) agree on a range when key timeframe, bounds, counts and hash all match. `missingSlots` counts
 * expected slots without a bar, so a range that converged by losing bars does not look repaired.
 */
export interface ChartDigest {
  readonly key: SeriesKey;
  readonly from: number;
  readonly to: number;
  readonly expectedSlots: number;
  readonly bars: number;
  readonly missingSlots: number;
  readonly revised: number;
  readonly conflicts: number;
  /** FNV-1a over (t, o, h, l, c, v, flags) per bar. Flags are included, so a lost revision marker changes the hash. */
  readonly hash: string;
}

export interface ChartEvents {
  crosshair: CrosshairEvent;
  viewport: ViewportEvent;
  needData: NeedDataEvent;
  status: StatusEvent;
  /** Ruler measurement finished (σ ruler, WS8). */
  measure: MoveMeasurement;
  stats: IngestStats;
  /** Fired once, first thing in destroy(). Feed connections subscribe to release themselves. */
  destroy: { readonly reason: "destroy" };
}

export type Unsubscribe = () => void;

export interface ChartApi {
  /** Start a series. Returns its key; data for earlier keys is rejected from now on. Emits needData("initial"). */
  setSeries(series: SeriesDescriptor): SeriesKey;
  /**
   * Switch timeframe, keeping the user's place (anchor: crosshair time, else viewport centre, else live edge).
   * Returns the new key and emits needData("initial") for it.
   */
  setTimeframe(timeframe: string): SeriesKey;
  /** Explicit reset: discard all bars and live ticks for `key`, then load these final bars. Test harnesses use this. */
  replaceHistory(key: SeriesKey, bars: readonly Bar[]): void;
  /** Merge a history page. Live ticks are preserved; forming bars become snapshots (see HistoryPage). */
  mergeHistory(key: SeriesKey, page: HistoryPage): void;
  /** Live ticks. Out-of-order and duplicate ticks are safe (docs/03-data-contracts.md §4). */
  pushTicks(key: SeriesKey, ticks: readonly Tick[]): void;
  /** Live or backfilled bars with explicit authority (bar streams). */
  pushBars(key: SeriesKey, updates: readonly BarUpdate[]): void;
  /** Transport health from the feed connection. Per-symbol freshness is derived from quote times. */
  setTransportState(state: FeedState): void;
  /** Source facts that are not connection state. */
  setSourceStatus(status: { readonly simulated?: boolean; readonly marketOpen?: boolean | null }): void;
  /**
   * Mark a repair in flight for a range, so its slots render as pending until mergeHistory lands
   * or the returned unsubscribe handle is called (e.g. on failed/aborted fetch).
   */
  markPending(key: SeriesKey, from: number, to: number): Unsubscribe;
  /** Fingerprint a range of the current series, for convergence checks. Null for a stale key. */
  digest(key: SeriesKey, from: number, to: number): ChartDigest | null;
  setOptions(options: ChartOptions): void;
  /** Re-measure the container. Normally automatic (ResizeObserver); call it when embedding where observers are unavailable. */
  resize(width?: number, height?: number): void;
  goLive(): void;
  fitAll(): void;
  on<K extends keyof ChartEvents>(event: K, cb: (payload: ChartEvents[K]) => void): Unsubscribe;
  /** Emit "destroy", then release every listener, observer, timer, frame callback and canvas. Idempotent. */
  destroy(): void;
}
