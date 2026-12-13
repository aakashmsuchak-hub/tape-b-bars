/**
 * The definitional merge rule: a bucket's bar is a pure function of the SET
 * of inputs it has received. Arrival order and duplicates cannot change the
 * result. This file is the specification; docs/03-data-contracts.md §4 is its
 * prose form, and fixtures/conformance/series/*.json are its test vectors.
 */
import { type Bar, BarFlag, type BarCell, type Tick } from "../types.js";

export interface FinalInput {
  readonly bar: Bar;
  /** Source revision (e.g. response time, Unix ms). Higher revision wins; 0 when unknown. */
  readonly rev: number;
}

export interface SnapshotInput {
  readonly bar: Bar;
  /** When the snapshot was observed, Unix ms. Volume from ticks after asOf is added to the snapshot's. */
  readonly asOf: number;
  /**
   * Latest source event the snapshot is guaranteed to include, Unix ms. A tick with ts > cutoff may be
   * missing from the snapshot, so it beats the snapshot's close. Sources that do not state a cutoff get
   * asOf - SNAPSHOT_CUTOFF_SLACK_MS (response time cannot prove what the vendor included).
   */
  readonly cutoff: number;
}

export const SNAPSHOT_CUTOFF_SLACK_MS = 5_000;

export interface BucketInputs {
  /** Bucket open, Unix seconds. */
  readonly t: number;
  readonly finals: readonly FinalInput[];
  readonly snapshots: readonly SnapshotInput[];
  /** Already deduplicated by tickIdentity. Any order. */
  readonly ticks: readonly Tick[];
}

/** Identity used for dedupe when the source gives no `id`. */
export function tickIdentity(tick: Tick): string {
  if (tick.id !== undefined) return `id:${tick.id}`;
  return `${tick.ts}|${tick.seq ?? ""}|${tick.p}|${tick.size ?? ""}`;
}

/**
 * Total order over ticks: (ts, seq, p, size). Missing seq sorts before any seq.
 * Any consistent total order makes open/close order-independent; this one
 * matches arrival order whenever the relay assigns seq.
 */
export function compareTicks(a: Tick, b: Tick): number {
  if (a.ts !== b.ts) return a.ts - b.ts;
  const sa = a.seq ?? -1;
  const sb = b.seq ?? -1;
  if (sa !== sb) return sa - sb;
  if (a.p !== b.p) return a.p - b.p;
  return (a.size ?? -1) - (b.size ?? -1);
}

function compareBarsLex(a: Bar, b: Bar): number {
  return a.c - b.c || a.h - b.h || a.l - b.l || a.o - b.o || nanSafe(a.v) - nanSafe(b.v);
}

function nanSafe(v: number): number {
  return Number.isNaN(v) ? -Infinity : v;
}

/** Highest revision wins (so a later downward correction is accepted); equal revisions tie-break lexicographically. */
export function pickFinal(finals: readonly FinalInput[]): { final: Bar; conflict: boolean } {
  let best = finals[0]!;
  let conflict = false;
  for (let i = 1; i < finals.length; i++) {
    const f = finals[i]!;
    if (!sameBar(f.bar, best.bar)) conflict = true;
    if (f.rev > best.rev || (f.rev === best.rev && compareBarsLex(f.bar, best.bar) > 0)) best = f;
  }
  return { final: best.bar, conflict };
}

function sameBar(a: Bar, b: Bar): boolean {
  return a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && (a.v === b.v || (Number.isNaN(a.v) && Number.isNaN(b.v)));
}

/** Bar from snapshots and ticks only, ignoring finals. Null when there is no input. */
export function resolveProvisional(inp: BucketInputs): Bar | null {
  let snap: SnapshotInput | null = null;
  for (const s of inp.snapshots) {
    if (snap === null || s.asOf > snap.asOf || (s.asOf === snap.asOf && compareBarsLex(s.bar, snap.bar) > 0)) snap = s;
  }
  if (snap === null && inp.ticks.length === 0) return null;

  // Canonical order makes floating-point volume sums exactly order-independent.
  const ticks = [...inp.ticks].sort(compareTicks);
  let h = snap ? snap.bar.h : -Infinity;
  let l = snap ? snap.bar.l : Infinity;
  let v = snap ? snap.bar.v : Number.NaN;
  for (const tk of ticks) {
    if (tk.p > h) h = tk.p;
    if (tk.p < l) l = tk.p;
    if (tk.size !== undefined && (snap === null || tk.ts > snap.asOf)) v = (Number.isNaN(v) ? 0 : v) + tk.size;
  }
  const first = ticks[0];
  const last = ticks[ticks.length - 1];
  const o = snap ? snap.bar.o : first!.p;
  const c = last !== undefined && (snap === null || last.ts > snap.cutoff) ? last.p : snap!.bar.c;
  return { t: inp.t, o, h, l, c, v };
}

/** Relative tolerance under which a final bar "agrees" with the provisional one. */
export const REVISION_EPSILON = 1e-9;

function differs(a: number, b: number): boolean {
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return Math.abs(a - b) > REVISION_EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
}

export function barsDiffer(a: Bar, b: Bar): boolean {
  return differs(a.o, b.o) || differs(a.h, b.h) || differs(a.l, b.l) || differs(a.c, b.c);
}

export function resolveBucket(inp: BucketInputs): BarCell | null {
  const provisional = resolveProvisional(inp);
  let flags = 0;
  if (inp.snapshots.length > 0) flags |= BarFlag.SNAPSHOT;
  if (inp.ticks.length > 0) flags |= BarFlag.TICKS;

  if (inp.finals.length > 0) {
    const { final: f, conflict } = pickFinal(inp.finals);
    flags |= BarFlag.FINAL;
    if (conflict) flags |= BarFlag.CONFLICT;
    if (provisional !== null && barsDiffer(f, provisional)) flags |= BarFlag.REVISED;
    return { t: inp.t, o: f.o, h: f.h, l: f.l, c: f.c, v: f.v, flags };
  }
  if (provisional === null) return null;
  return { ...provisional, flags };
}

/** Structural validity of a bar from any source. Invalid bars are counted and dropped, never repaired silently. */
export function isValidBar(b: Bar): boolean {
  return (
    Number.isInteger(b.t) &&
    Number.isFinite(b.o) &&
    Number.isFinite(b.h) &&
    Number.isFinite(b.l) &&
    Number.isFinite(b.c) &&
    (Number.isNaN(b.v) || (Number.isFinite(b.v) && b.v >= 0)) &&
    b.h >= Math.max(b.o, b.c, b.l) &&
    b.l <= Math.min(b.o, b.c)
  );
}

export function isValidTick(t: Tick): boolean {
  return (
    Number.isFinite(t.ts) &&
    t.ts > 0 &&
    Number.isFinite(t.p) &&
    (t.size === undefined || (Number.isFinite(t.size) && t.size >= 0)) &&
    (t.seq === undefined || Number.isInteger(t.seq))
  );
}
