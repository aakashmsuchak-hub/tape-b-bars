/**
 * SeriesStore contract plus ReferenceSeriesStore, the executable oracle and
 * the store the first release ships on (correct by construction; at ~1 event
 * per second and a few thousand bars its speed is ample).
 */
import { alignTime, type Timeframe } from "../time/timeframe.js";
import { type Bar, type BarCell, BarFlag, type BarUpdate, type IngestStats, type Tick } from "../types.js";
import {
  type BucketInputs,
  type FinalInput,
  isValidBar,
  isValidTick,
  resolveBucket,
  resolveProvisional,
  SNAPSHOT_CUTOFF_SLACK_MS,
  type SnapshotInput,
  tickIdentity,
} from "./resolve.js";

/** What changed after an ingest call. Lets the scene builder repaint only what moved. */
export interface ChangeSet {
  /** Store revision after the change. Monotonic; bumps on every effective change, including resets. */
  readonly revision: number;
  /** Inclusive bucket-open range touched, or null if no bar changed. */
  readonly touched: { readonly from: number; readonly to: number } | null;
  /** True when a bucket was added after the previous last bucket (new live bar). */
  readonly appended: boolean;
  /** True when previous content was discarded (setHistory). Renderers must drop anything derived from it. */
  readonly reset: boolean;
  /** Buckets that received late ticks after their per-event state was compacted. The feed should backfill them. */
  readonly needsRepair: readonly number[];
}

/** For a REVISED bar: what live data said and what the final says. Powers the integrity inspector. */
export interface RevisionDetail {
  readonly t: number;
  readonly provisional: Bar;
  readonly final: Bar;
}

/** Order-independent fingerprint of a range, for convergence checks through the public API. */
export interface SeriesDigest {
  readonly from: number;
  readonly to: number;
  readonly count: number;
  readonly revised: number;
  readonly conflicts: number;
  /** FNV-1a over (t, o, h, l, c, v, flags) of every bar in range, hex. Volume rounded to 1e-9 relative. */
  readonly hash: string;
}

export interface SeriesStoreOptions {
  readonly timeframe: Timeframe;
  /** Bucket anchor for session-anchored intraday bars, Unix seconds. Default 0. */
  readonly anchorSec?: number;
  /**
   * How many of the newest buckets accept live ticks. Ticks for older buckets are dropped and reported
   * in ChangeSet.needsRepair; history backfill repairs those buckets with final bars. Default 8.
   */
  readonly retainBuckets?: number;
  /**
   * Cap on per-event state held for one bucket, independent of timeframe (a daily bar at 1 Hz would
   * otherwise hold 86,400 ticks). Above the cap the bucket's ticks are folded into a self-snapshot whose
   * cutoff is the newest folded tick: duplicates older than the fold point stay harmless. Default 2048.
   */
  readonly maxTicksPerBucket?: number;
}

export interface SeriesStore {
  readonly revision: number;
  readonly length: number;
  readonly stats: IngestStats;
  /** Replace everything with these final bars. Explicit reset: live ticks are discarded too. */
  setHistory(bars: readonly Bar[], rev?: number): ChangeSet;
  /** Merge bars (history pages, backfill, live bar stream). Keeps live ticks. */
  mergeBars(updates: readonly BarUpdate[]): ChangeSet;
  applyTicks(ticks: readonly Tick[]): ChangeSet;
  /** Count data that arrived for a stale series key (the chart does the key check). */
  countStale(n: number): void;
  indexOf(t: number): number;
  floorIndex(t: number): number;
  at(index: number): BarCell | undefined;
  first(): BarCell | undefined;
  last(): BarCell | undefined;
  slice(fromIndex: number, toIndex: number): BarCell[];
  revisionDetail(t: number): RevisionDetail | null;
  digest(fromT: number, toT: number): SeriesDigest;
}

interface MutableInputs {
  t: number;
  finals: FinalInput[];
  snapshots: SnapshotInput[];
  ticks: Map<string, Tick>;
  /** Folded or compacted provisional state, as a snapshot that outranks folded ticks. */
  folded: SnapshotInput | null;
  /** Provenance bits of state that was folded away (TICKS, SNAPSHOT). */
  foldedFlags: number;
  compacted: boolean;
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
    staleDropped: 0,
  };
}

export class ReferenceSeriesStore implements SeriesStore {
  readonly #tf: Timeframe;
  readonly #anchor: number;
  readonly #retain: number;
  readonly #maxTicks: number;
  #buckets = new Map<number, MutableInputs>();
  #times: number[] = [];
  #cells = new Map<number, BarCell>();
  #revision = 0;
  #stats = emptyStats();

  constructor(opts: SeriesStoreOptions) {
    this.#tf = opts.timeframe;
    this.#anchor = opts.anchorSec ?? 0;
    this.#retain = Math.max(1, opts.retainBuckets ?? 8);
    this.#maxTicks = Math.max(16, opts.maxTicksPerBucket ?? 2048);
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

  setHistory(bars: readonly Bar[], rev = 0): ChangeSet {
    const hadContent = this.#times.length > 0;
    this.#buckets.clear();
    this.#cells.clear();
    this.#times = [];
    const cs = this.mergeBars(bars.map((bar) => ({ bar, authority: "final" as const, asOf: rev })));
    if (cs.touched !== null) return { ...cs, reset: true };
    if (hadContent) this.#revision++;
    return { revision: this.#revision, touched: null, appended: false, reset: true, needsRepair: [] };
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
      if (u.authority === "final") {
        b.finals.push({ bar: u.bar, rev: Number.isFinite(u.asOf) ? (u.asOf as number) : 0 });
      } else {
        const asOf = u.asOf as number;
        b.snapshots.push({ bar: u.bar, asOf, cutoff: Number.isFinite(u.cutoff) ? (u.cutoff as number) : asOf - SNAPSHOT_CUTOFF_SLACK_MS });
      }
      this.#stats.barsApplied++;
      touched.push(u.bar.t);
    }
    const cs = this.#commit(touched, prevLast, []);
    this.#compact();
    return cs;
  }

  applyTicks(ticks: readonly Tick[]): ChangeSet {
    const touched: number[] = [];
    const repair: number[] = [];
    const prevLast = this.#lastTime();
    for (const tick of ticks) {
      if (!isValidTick(tick)) {
        this.#stats.ticksInvalid++;
        continue;
      }
      const t = alignTime(Math.floor(tick.ts / 1000), this.#tf, this.#anchor);
      // One horizon rule for every path: only the newest `retain` buckets accept ticks.
      if (t < this.#horizonTime() || this.#buckets.get(t)?.compacted === true) {
        this.#stats.ticksLateDropped++;
        if (!repair.includes(t)) repair.push(t);
        continue;
      }
      const b = this.#bucket(t);
      const key = tickIdentity(tick);
      if (b.ticks.has(key)) {
        this.#stats.ticksDuplicate++;
        continue;
      }
      // Ticks for a final bucket are recorded: they cannot change OHLC (final wins) but feed REVISED
      // provenance, which keeps flags independent of arrival order.
      b.ticks.set(key, tick);
      if (b.finals.length > 0) this.#stats.ticksIgnoredFinal++;
      else this.#stats.ticksApplied++;
      if (b.ticks.size > this.#maxTicks) this.#fold(b);
      touched.push(t);
    }
    const cs = this.#commit(touched, prevLast, repair);
    this.#compact();
    return cs;
  }

  countStale(n: number): void {
    this.#stats.staleDropped += n;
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

  revisionDetail(t: number): RevisionDetail | null {
    const cell = this.#cells.get(t);
    const b = this.#buckets.get(t);
    if (!cell || !b || (cell.flags & BarFlag.REVISED) === 0) return null;
    const provisional = resolveProvisional(provisionalInputs(b));
    if (provisional === null) return null;
    return { t, provisional, final: { t, o: cell.o, h: cell.h, l: cell.l, c: cell.c, v: cell.v } };
  }

  digest(fromT: number, toT: number): SeriesDigest {
    let h = 0x811c9dc5;
    let count = 0;
    let revised = 0;
    let conflicts = 0;
    const mix = (x: number) => {
      const s = Number.isNaN(x) ? "n" : String(x);
      for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
      h = Math.imul(h ^ 0x7c, 0x01000193) >>> 0;
    };
    const start = Math.max(0, this.floorIndex(fromT - 1) + 1);
    for (let i = start; i < this.#times.length; i++) {
      const c = this.at(i)!;
      if (c.t > toT) break;
      count++;
      if (c.flags & BarFlag.REVISED) revised++;
      if (c.flags & BarFlag.CONFLICT) conflicts++;
      mix(c.t);
      mix(c.o);
      mix(c.h);
      mix(c.l);
      mix(c.c);
      mix(Number.isNaN(c.v) ? Number.NaN : Number(c.v.toPrecision(10)));
      mix(c.flags);
    }
    return { from: fromT, to: toT, count, revised, conflicts, hash: h.toString(16).padStart(8, "0") };
  }

  #lastTime(): number {
    return this.#times.length > 0 ? this.#times[this.#times.length - 1]! : -Infinity;
  }

  /** Oldest bucket open that still accepts ticks. */
  #horizonTime(): number {
    const n = this.#times.length;
    return n > this.#retain ? this.#times[n - this.#retain]! : -Infinity;
  }

  #bucket(t: number): MutableInputs {
    let b = this.#buckets.get(t);
    if (!b) {
      b = { t, finals: [], snapshots: [], ticks: new Map(), folded: null, foldedFlags: 0, compacted: false };
      this.#buckets.set(t, b);
    }
    return b;
  }

  #commit(touched: number[], prevLast: number, needsRepair: number[]): ChangeSet {
    if (touched.length === 0) return { revision: this.#revision, touched: null, appended: false, reset: false, needsRepair };
    let from = Infinity;
    let to = -Infinity;
    for (const t of touched) {
      const cell = resolveInputs(this.#buckets.get(t)!);
      if (cell === null) continue;
      if (!this.#cells.has(t)) this.#insertTime(t);
      this.#cells.set(t, cell);
      if (t < from) from = t;
      if (t > to) to = t;
    }
    this.#revision++;
    return { revision: this.#revision, touched: { from, to }, appended: to > prevLast, reset: false, needsRepair };
  }

  #insertTime(t: number): void {
    const i = this.floorIndex(t) + 1;
    this.#times.splice(i, 0, t);
  }

  /** Fold a bucket's ticks into a self-snapshot that preserves its provisional OHLC and provenance. */
  #fold(b: MutableInputs): void {
    const prov = resolveProvisional(provisionalInputs(b));
    let newest = -Infinity;
    for (const tk of b.ticks.values()) if (tk.ts > newest) newest = tk.ts;
    if (prov !== null) b.folded = { bar: prov, asOf: newest, cutoff: newest };
    b.foldedFlags |= (b.ticks.size > 0 ? BarFlag.TICKS : 0) | (b.snapshots.length > 0 ? BarFlag.SNAPSHOT : 0);
    b.ticks.clear();
    b.snapshots = [];
  }

  /** Buckets older than the horizon: fold per-event state (bounded memory) and refuse further ticks. */
  #compact(): void {
    const horizon = this.#horizonTime();
    for (const t of this.#times) {
      if (t >= horizon) break;
      const b = this.#buckets.get(t);
      if (!b || b.compacted) continue;
      if (b.ticks.size > 0 || b.snapshots.length > 0) this.#fold(b);
      b.compacted = true;
    }
  }
}

/** Snapshots and ticks for provisional resolution, including any folded state. */
function provisionalInputs(b: MutableInputs): BucketInputs {
  return {
    t: b.t,
    finals: [],
    snapshots: b.folded ? [b.folded, ...b.snapshots] : b.snapshots,
    ticks: [...b.ticks.values()],
  };
}

function resolveInputs(b: MutableInputs): BarCell | null {
  const inputs = provisionalInputs(b);
  const cell = resolveBucket({ ...inputs, finals: b.finals });
  if (cell === null) return null;
  if (b.folded === null) return cell;
  // The folded self-snapshot is an implementation detail: report the provenance it replaced.
  const ownSnapshot = b.snapshots.length > 0 || (b.foldedFlags & BarFlag.SNAPSHOT) !== 0 ? BarFlag.SNAPSHOT : 0;
  return { ...cell, flags: (cell.flags & ~BarFlag.SNAPSHOT) | ownSnapshot | (b.foldedFlags & BarFlag.TICKS) };
}
