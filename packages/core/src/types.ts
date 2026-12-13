/**
 * Core data contracts. Every type here is plain data: numbers, strings,
 * booleans, arrays. No classes, no Date, no DOM. A Dart port maps each one to
 * a final class with the same fields (see docs/porting-flutter.md).
 *
 * Units, fixed for the whole codebase:
 *   - Bar time `t`        : integer Unix SECONDS (UTC), the bucket's open boundary.
 *   - Event time `ts`     : integer Unix MILLISECONDS (UTC), when the event happened at the source.
 *   - Prices and volumes  : IEEE-754 doubles. Volume NaN = "this feed has no volume".
 *   - Pixels              : CSS pixels in core; the host multiplies by devicePixelRatio.
 */

/** A bucket of trading activity. `t` is the bucket's open boundary in Unix seconds. */
export interface Bar {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  /** NaN when the source provides no volume (e.g. Twelve Data crypto and forex). */
  readonly v: number;
}

/**
 * A single price observation from a live stream.
 *
 * Ordering key is (ts, seq, p). `seq` is assigned by the relay in arrival order
 * per symbol; it breaks ties for events that share a timestamp (Twelve Data
 * stamps price events in whole seconds, so ties are common).
 */
export interface Tick {
  /** Source event time, Unix ms. */
  readonly ts: number;
  /** Price. */
  readonly p: number;
  /** Additive size for this event. Omit when unknown. Requires dedupe (see merge rules). */
  readonly size?: number;
  /** Relay-assigned monotonically increasing sequence number per symbol stream. */
  readonly seq?: number;
  /** Stable event identity when the source provides one; otherwise identity is (ts, seq, p, size). */
  readonly id?: string;
}

/** How authoritative a bar delivered by a history source or bar stream is. */
export type BarAuthority =
  /** Closed bucket, will not change. Wins over everything else for that bucket. */
  | "final"
  /** Snapshot of a still-forming bucket, true as of `asOf` (Unix ms). Merged with ticks after `asOf`. */
  | "snapshot";

export interface BarUpdate {
  readonly bar: Bar;
  readonly authority: BarAuthority;
  /**
   * Snapshot: required, when it was observed (Unix ms).
   * Final: optional source revision (Unix ms of the response). Among conflicting finals the highest asOf wins,
   * so a later downward correction is accepted; the bar is flagged CONFLICT.
   */
  readonly asOf?: number;
  /** Snapshot only: latest source event it is guaranteed to include. Default asOf - SNAPSHOT_CUTOFF_SLACK_MS. */
  readonly cutoff?: number;
}

/**
 * Provenance bit flags carried per bar slot. Drives the integrity overlay.
 * Flags are a pure function of the SET of inputs a bucket has received,
 * never of arrival order (see docs/03-data-contracts.md §4).
 */
export const BarFlag = {
  NONE: 0,
  /** At least one final bar was applied. */
  FINAL: 1 << 0,
  /** At least one snapshot was applied. */
  SNAPSHOT: 1 << 1,
  /** At least one live tick contributed. */
  TICKS: 1 << 2,
  /** A final bar disagreed with what ticks/snapshots alone had produced. */
  REVISED: 1 << 3,
  /** Two or more finals for this bucket disagreed; the highest source revision was kept. */
  CONFLICT: 1 << 4,
} as const;
export type BarFlags = number;

/** A resolved bar plus its provenance flags, as stored and rendered. */
export interface BarCell extends Bar {
  readonly flags: BarFlags;
}

/** Counters the store exposes so a harness can prove what happened to every event. */
export interface IngestStats {
  readonly ticksApplied: number;
  readonly ticksDuplicate: number;
  /** Ticks for a bucket that already has a final bar. Recorded for provenance; they cannot change OHLC. */
  readonly ticksIgnoredFinal: number;
  /** Ticks older than the retention horizon (their bucket is compacted). Backfill repairs these. */
  readonly ticksLateDropped: number;
  readonly ticksInvalid: number;
  readonly barsApplied: number;
  readonly barsInvalid: number;
  /** Data addressed to a series key that is no longer current (stale timeframe or symbol response). */
  readonly staleDropped: number;
}

/** Why a slot on the time axis has no bar. Drives gap rendering. */
export type GapKind =
  /** Expected slot (inside a session) that no history response has covered. */
  | "missing"
  /** Backfill for this slot is in flight. */
  | "pending"
  /**
   * A history response covered this slot and returned no bar. Meaning unknown: the source may have
   * omitted it. This is the honest kind for Twelve Data, which does not guarantee "absent = no trades".
   */
  | "absent-in-source"
  /** The source guarantees that an absent bar means nothing traded (HistoryPage.absentMeans = "no-trades"). */
  | "no-trades";

export interface GapRange {
  /** First missing bucket open, Unix seconds. */
  readonly from: number;
  /** Last missing bucket open, Unix seconds (inclusive). */
  readonly to: number;
  readonly kind: GapKind;
}

/**
 * Transport (socket) state of a live feed. Says nothing about any one symbol: per-symbol quote
 * freshness, market closure and simulation are separate (api.ts StatusEvent).
 */
export type FeedState =
  | "idle"
  | "connecting"
  | "live"
  /** Connected but no message at all (not even a heartbeat) within the staleness budget. */
  | "stale"
  | "reconnecting"
  /** Reconnected; backfilling the gap before declaring live. */
  | "resyncing"
  | "closed";

export interface PriceFormat {
  readonly usd?: boolean;
  /** Decimal places for axis and crosshair labels. */
  readonly precision: number;
  /** Smallest price increment, for magnet snapping and label rounding. */
  readonly minMove: number;
}

export interface SeriesDescriptor {
  /** Opaque series key, e.g. "BTC/USD". Never rendered into the DOM. */
  readonly symbol: string;
  readonly timeframe: string;
  readonly priceFormat: PriceFormat;
  /** Session calendar id; see scale/contracts.ts SessionCalendar. */
  readonly session: string;
  /** Whether the feed carries volume. When false the volume pane is hidden, not drawn empty. */
  readonly hasVolume: boolean;
  /** Quote age after which the series reads "stale" (default 60 000 ms). Crypto ticks can be tens of seconds apart. */
  readonly staleAfterMs?: number;
}
