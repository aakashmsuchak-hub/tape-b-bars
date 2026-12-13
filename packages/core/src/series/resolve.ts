/**
 * The definitional merge rule: a bucket's bar is a pure function of the SET
 * of inputs it has received. Arrival order and duplicates cannot change the
 * result. This file is the specification; docs/03-data-contracts.md §4 is its
 * prose form, and fixtures/conformance/series/*.json are its test vectors.
 *
 * Production stores (WS1) update incrementally for speed, but must produce
 * exactly what `resolveBucket` produces for the same input set. The property
 * tests in packages/core/test/series.property.test.ts enforce that.
 */
import { type Bar, BarFlag, type BarCell, type Tick } from "../types.js";

export interface BucketInputs {
  /** Bucket open, Unix seconds. */
  readonly t: number;
  readonly finals: readonly Bar[];
  readonly snapshots: readonly { readonly bar: Bar; readonly asOf: number }[];
  /** Already deduplicated by tickIdentity. */
  readonly ticks: readonly Tick[];
}

/** Identity used for dedupe when the source gives no `id`. */
export function tickIdentity(tick: Tick): string {
  if (tick.id !== undefined) return `id:${tick.id}`;
  return `${tick.ts}|${tick.seq ?? ""}|${tick.p}|${tick.size ?? ""}`;
}

/**
 * Total order over ticks: (ts, seq, p). Missing seq sorts before any seq.
 * Any consistent total order makes open/close order-independent; this one
 * matches arrival order whenever the relay assigns seq.
 */
export function compareTicks(a: Tick, b: Tick): number {
  if (a.ts !== b.ts) return a.ts - b.ts;
  const sa = a.seq ?? -1;
  const sb = b.seq ?? -1;
  if (sa !== sb) return sa - sb;
  return a.p - b.p;
}

/** Deterministic pick when several finals arrive for one bucket: lexicographic max of (c, h, l, o, v). */
function pickFinal(finals: readonly Bar[]): Bar {
  let best = finals[0]!;
  for (let i = 1; i < finals.length; i++) {
    const f = finals[i]!;
    if (compareBarsLex(f, best) > 0) best = f;
  }
  return best;
}

function compareBarsLex(a: Bar, b: Bar): number {
  return a.c - b.c || a.h - b.h || a.l - b.l || a.o - b.o || nanSafe(a.v) - nanSafe(b.v);
}

function nanSafe(v: number): number {
  return Number.isNaN(v) ? -Infinity : v;
}

/** Bar from snapshots and ticks only, ignoring finals. Null when there is no input. */
export function resolveProvisional(inp: BucketInputs): Bar | null {
  let snap: { bar: Bar; asOf: number } | null = null;
  for (const s of inp.snapshots) {
    if (snap === null || s.asOf > snap.asOf || (s.asOf === snap.asOf && compareBarsLex(s.bar, snap.bar) > 0)) {
      snap = s;
    }
  }
  if (snap === null && inp.ticks.length === 0) return null;

  let first: Tick | null = null;
  let last: Tick | null = null;
  let h = snap ? snap.bar.h : -Infinity;
  let l = snap ? snap.bar.l : Infinity;
  let v = snap ? snap.bar.v : Number.NaN;
  for (const tk of inp.ticks) {
    if (first === null || compareTicks(tk, first) < 0) first = tk;
    if (last === null || compareTicks(tk, last) > 0) last = tk;
    if (tk.p > h) h = tk.p;
    if (tk.p < l) l = tk.p;
    // Sizes after the snapshot's asOf are not yet counted in the snapshot volume.
    if (tk.size !== undefined && (snap === null || tk.ts > snap.asOf)) {
      v = (Number.isNaN(v) ? 0 : v) + tk.size;
    }
  }

  const o = snap ? snap.bar.o : first!.p;
  // A snapshot ranks after every tick with ts <= asOf.
  const c = last !== null && (snap === null || last.ts > snap.asOf) ? last.p : snap!.bar.c;
  return { t: inp.t, o, h, l, c, v };
}

/** Relative tolerance under which a final bar "agrees" with the provisional one. */
export const REVISION_EPSILON = 1e-9;

function differs(a: number, b: number): boolean {
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return Math.abs(a - b) > REVISION_EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
}

export function resolveBucket(inp: BucketInputs): BarCell | null {
  const provisional = resolveProvisional(inp);
  let flags = 0;
  if (inp.snapshots.length > 0) flags |= BarFlag.SNAPSHOT;
  if (inp.ticks.length > 0) flags |= BarFlag.TICKS;

  if (inp.finals.length > 0) {
    const f = pickFinal(inp.finals);
    flags |= BarFlag.FINAL;
    if (
      provisional !== null &&
      (differs(f.o, provisional.o) || differs(f.h, provisional.h) || differs(f.l, provisional.l) || differs(f.c, provisional.c))
    ) {
      flags |= BarFlag.REVISED;
    }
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
