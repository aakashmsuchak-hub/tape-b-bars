/**
 * SeriesStore contract plus ReferenceSeriesStore, the executable oracle.
 *
 * ReferenceSeriesStore is deliberately simple (Map of input sets, re-resolve on
 * every change). It is the ground truth for tests, not the production store.
 * WS1 delivers a columnar Float64Array store with incremental merge and a
 * min/max LOD pyramid that must match this oracle on every property test.
 */
import { alignTime, type Timeframe } from "../time/timeframe.js";
import { type Bar, type BarCell, BarFlag, type BarUpdate, type IngestStats, type Tick } from "../types.js";
import { type BucketInputs, isValidBar, isValidTick, resolveBucket, tickIdentity } from "./resolve.js";

/** What changed after an ingest call. Lets the scene builder repaint only what moved. */
export interface ChangeSet {
  /** Store revision after the change. Monotonic. */
  readonly revision: number;
  /** Inclusive bucket-open range touched, or null if nothing changed. */
  readonly touched: { readonly from: number; readonly to: number } | null;
  /** True when a bucket was added after the previous last bucket (new live bar). */
  readonly appended: boolean;
}

export interface SeriesStoreOptions {
  readonly timeframe: Timeframe;
  /** Bucket anchor for session-anchored intraday bars, Unix seconds. Default 0. */
  readonly anchorSec?: number;
  /**
   * How many of the newest buckets keep per-event dedupe state. Ticks for
   * older buckets are dropped and counted (ticksLateDropped); history backfill
   * repairs those buckets with final bars. Bounds memory. Default 8.
   */
  readonly retainBuckets?: number;
}

export interface SeriesStore {
  readonly revision: number;
  readonly length: number;
  readonly stats: IngestStats;
  /** Replace everything with this history (final bars). */
  setHistory(bars: readonly Bar[]): ChangeSet;
  /** Merge a page of history (older or overlapping). Overlaps resolve by the merge rules. */
  mergeBars(updates: readonly BarUpdate[]): ChangeSet;
  applyTicks(ticks: readonly Tick[]): ChangeSet;
  /** Index of the bucket opening at exactly `t`, or -1. */
  indexOf(t: number): number;
  /** Last index whose bucket opens at or before `t`, or -1. */
  floorIndex(t: number): number;
  at(index: number): BarCell | undefined;
  first(): BarCell | undefined;
  last(): BarCell | undefined;
  /** Copy of cells in [fromIndex, toIndex). For tests and export; renderers use columnar views in WS1. */
  slice(fromIndex: number, toIndex: number): BarCell[];
}

interface MutableInputs {
  t: number;
  finals: Bar[];
  snapshots: { bar: Bar; asOf: number }[];
  ticks: Map<string, Tick>;
  /** Per-event state dropped; the resolved bar was frozen into `frozen`. */
  compacted: boolean;
  frozen: Bar | null;
  frozenFlags: number;
}

type MutableStats = { -readonly [K in keyof IngestStats]: IngestStats[K] };

function emptyStats(): MutableStats {
  return {
    ticksApplied: 0,
    ticksDuplicate: 0,
    ticksIgnoredFinal: 0,
    ticksLateDropped: 0,
    ticksInvalid: 0,
    barsApplied: 0,
    barsInvalid: 0,
  };
}

export class ReferenceSeriesStore implements SeriesStore {
  readonly #tf: Timeframe;
  readonly #anchor: number;
  readonly #retain: number;
  #buckets = new Map<number, MutableInputs>();
  #times: number[] = [];
  #cells = new Map<number, BarCell>();
  #revision = 0;
  #stats = emptyStats();

  constructor(opts: SeriesStoreOptions) {
    this.#tf = opts.timeframe;
    this.#anchor = opts.anchorSec ?? 0;
    this.#retain = Math.max(1, opts.retainBuckets ?? 8);
  }

  get revision(): number {
    return this.#revision;
  }
  get length(): number {
    return this.#times.length;
  }
  get stats(): IngestStats {
    return { ...this.#stats };
  }

  setHistory(bars: readonly Bar[]): ChangeSet {
    this.#buckets.clear();
    this.#cells.clear();
    this.#times = [];
    this.#stats = emptyStats();
    return this.mergeBars(bars.map((bar) => ({ bar, authority: "final" as const })));
  }

  mergeBars(updates: readonly BarUpdate[]): ChangeSet {
    const touched: number[] = [];
    const prevLast = this.#lastTime();
    for (const u of updates) {
      const aligned = alignTime(u.bar.t, this.#tf, this.#anchor);
      if (!isValidBar(u.bar) || aligned !== u.bar.t || (u.authority === "snapshot" && !Number.isFinite(u.asOf))) {
        this.#stats.barsInvalid++;
        continue;
      }
      const b = this.#bucket(u.bar.t);
      if (u.authority === "final") b.finals.push(u.bar);
      else b.snapshots.push({ bar: u.bar, asOf: u.asOf as number });
      this.#stats.barsApplied++;
      touched.push(u.bar.t);
    }
    return this.#commit(touched, prevLast);
  }

  applyTicks(ticks: readonly Tick[]): ChangeSet {
    const touched: number[] = [];
    const prevLast = this.#lastTime();
    for (const tick of ticks) {
      if (!isValidTick(tick)) {
        this.#stats.ticksInvalid++;
        continue;
      }
      const t = alignTime(Math.floor(tick.ts / 1000), this.#tf, this.#anchor);
      const existing = this.#buckets.get(t);
      if (existing?.compacted || (existing === undefined && this.#isBeyondHorizon(t))) {
        this.#stats.ticksLateDropped++;
        continue;
      }
      const b = existing ?? this.#bucket(t);
      const key = tickIdentity(tick);
      if (b.ticks.has(key)) {
        this.#stats.ticksDuplicate++;
        continue;
      }
      // Ticks for a final bucket are still recorded: they cannot change OHLC (final wins),
      // but they feed REVISED provenance, which keeps flags independent of arrival order.
      b.ticks.set(key, tick);
      if (b.finals.length > 0) this.#stats.ticksIgnoredFinal++;
      else this.#stats.ticksApplied++;
      touched.push(t);
    }
    const cs = this.#commit(touched, prevLast);
    this.#compact();
    return cs;
  }

  indexOf(t: number): number {
    const i = this.floorIndex(t);
    return i >= 0 && this.#times[i] === t ? i : -1;
  }

  floorIndex(t: number): number {
    let lo = 0;
    let hi = this.#times.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.#times[mid]! <= t) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  at(index: number): BarCell | undefined {
    const t = this.#times[index];
    return t === undefined ? undefined : this.#cells.get(t);
  }
  first(): BarCell | undefined {
    return this.at(0);
  }
  last(): BarCell | undefined {
    return this.at(this.#times.length - 1);
  }
  slice(fromIndex: number, toIndex: number): BarCell[] {
    const out: BarCell[] = [];
    const end = Math.min(toIndex, this.#times.length);
    for (let i = Math.max(0, fromIndex); i < end; i++) out.push(this.at(i)!);
    return out;
  }

  #lastTime(): number {
    return this.#times.length > 0 ? this.#times[this.#times.length - 1]! : -Infinity;
  }

  /** A tick for a bucket we have never seen, older than the retention window of the newest bucket. */
  #isBeyondHorizon(t: number): boolean {
    const n = this.#times.length;
    if (n === 0) return false;
    const horizonIdx = n - this.#retain;
    return horizonIdx > 0 && t < this.#times[horizonIdx]!;
  }

  #bucket(t: number): MutableInputs {
    let b = this.#buckets.get(t);
    if (!b) {
      b = { t, finals: [], snapshots: [], ticks: new Map(), compacted: false, frozen: null, frozenFlags: 0 };
      this.#buckets.set(t, b);
    }
    return b;
  }

  #commit(touched: number[], prevLast: number): ChangeSet {
    if (touched.length === 0) return { revision: this.#revision, touched: null, appended: false };
    let from = Infinity;
    let to = -Infinity;
    for (const t of touched) {
      const inputs = this.#buckets.get(t)!;
      const cell = resolveInputs(inputs);
      if (cell === null) continue;
      if (!this.#cells.has(t)) this.#insertTime(t);
      this.#cells.set(t, cell);
      if (t < from) from = t;
      if (t > to) to = t;
    }
    this.#revision++;
    return { revision: this.#revision, touched: { from, to }, appended: to > prevLast };
  }

  #insertTime(t: number): void {
    const i = this.floorIndex(t) + 1;
    this.#times.splice(i, 0, t);
  }

  /** Drop per-event state for buckets that fell out of the retention window. */
  #compact(): void {
    const n = this.#times.length;
    for (let i = 0; i < n - this.#retain; i++) {
      const b = this.#buckets.get(this.#times[i]!);
      if (b && !b.compacted && b.ticks.size > 0) {
        // Freeze the resolved bar so later final bars can still detect revisions.
        const cell = this.#cells.get(b.t)!;
        b.compacted = true;
        b.frozen = { t: cell.t, o: cell.o, h: cell.h, l: cell.l, c: cell.c, v: cell.v };
        b.frozenFlags = cell.flags & (BarFlag.SNAPSHOT | BarFlag.TICKS);
        b.snapshots = [];
        b.ticks.clear();
      }
    }
  }
}

function resolveInputs(b: MutableInputs): BarCell | null {
  if (!b.compacted || b.frozen === null) {
    const inputs: BucketInputs = { t: b.t, finals: b.finals, snapshots: b.snapshots, ticks: [...b.ticks.values()] };
    return resolveBucket(inputs);
  }
  // A compacted bucket resolves as if its frozen bar were a snapshot, but keeps its original provenance.
  const cell = resolveBucket({
    t: b.t,
    finals: b.finals,
    snapshots: [{ bar: b.frozen, asOf: Number.MAX_SAFE_INTEGER }, ...b.snapshots],
    ticks: [],
  });
  if (cell === null) return null;
  return { ...cell, flags: (cell.flags & (BarFlag.FINAL | BarFlag.REVISED)) | b.frozenFlags };
}
