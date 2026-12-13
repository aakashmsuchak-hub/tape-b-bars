/**
 * Property tests for the merge rules. These are the guarantees the demo's
 * chaos console exercises live: whatever order, duplication or batching the
 * network produces, the chart converges to the same bars.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  alignTime,
  type BarUpdate,
  type FinalInput,
  resolveBucket,
  SNAPSHOT_CUTOFF_SLACK_MS,
  type SnapshotInput,
  tickIdentity,
  parseTimeframe,
  ReferenceSeriesStore,
  type SeriesStore,
  type SeriesStoreOptions,
  type Tick,
} from "../src/index.js";
import { cellToWire } from "./helpers.js";

const IMPLEMENTATIONS: [string, (o: SeriesStoreOptions) => SeriesStore][] = [
  ["ReferenceSeriesStore", (o) => new ReferenceSeriesStore(o)],
];

const T0 = 1_797_148_800; // 1m-aligned
const BUCKETS = 5;

type Ev = { kind: "tick"; tick: Tick } | { kind: "bar"; update: BarUpdate };

const tickArb = (seq: number) =>
  fc
    .record({
      offsetMs: fc.integer({ min: 0, max: BUCKETS * 60_000 - 1 }),
      // Coarse timestamps so same-second ties are frequent, as with Twelve Data.
      p: fc.integer({ min: 90, max: 110 }),
      // Non-integer sizes: float addition is not associative, so this checks canonical summation.
      size: fc.option(fc.constantFrom(0, 0.1, 0.2, 0.3, 1, 2.5, 7), { nil: undefined }),
    })
    .map(({ offsetMs, p, size }): Ev => {
      const ts = T0 * 1000 + Math.floor(offsetMs / 1000) * 1000;
      const tick: Tick = size === undefined ? { ts, p, seq } : { ts, p, seq, size };
      return { kind: "tick", tick };
    });

const barArb = fc
  .record({
    bucket: fc.integer({ min: 0, max: BUCKETS - 1 }),
    o: fc.integer({ min: 90, max: 110 }),
    c: fc.integer({ min: 90, max: 110 }),
    up: fc.integer({ min: 0, max: 5 }),
    down: fc.integer({ min: 0, max: 5 }),
    v: fc.integer({ min: 0, max: 100 }),
    snapshot: fc.boolean(),
    asOfSec: fc.integer({ min: 0, max: 59 }),
    rev: fc.constantFrom(0, 1000, 2000),
  })
  .map(({ bucket, o, c, up, down, v, snapshot, asOfSec, rev }): Ev => {
    const t = T0 + bucket * 60;
    const bar = { t, o, h: Math.max(o, c) + up, l: Math.min(o, c) - down, c, v };
    return snapshot
      ? { kind: "bar", update: { bar, authority: "snapshot", asOf: (t + asOfSec) * 1000 } }
      : { kind: "bar", update: { bar, authority: "final", asOf: rev } };
  });

/** A set of distinct events (ticks get unique seq) plus the bars. */
const eventsArb = fc
  .tuple(fc.integer({ min: 0, max: 40 }), fc.array(barArb, { maxLength: 6 }))
  .chain(([nTicks, bars]) =>
    fc.tuple(...Array.from({ length: nTicks }, (_, i) => tickArb(i + 1))).map((ticks) => [...ticks, ...bars]),
  );

/** Deterministic permutation + duplication + batching of the same event set. */
const deliveryArb = (events: Ev[]) =>
  fc.record({
    order: fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: events.length, maxLength: events.length }),
    dups: fc.array(fc.nat({ max: Math.max(0, events.length - 1) }), { maxLength: events.length > 0 ? 10 : 0 }),
    batch: fc.integer({ min: 1, max: 7 }),
  });

function deliver(make: (o: SeriesStoreOptions) => SeriesStore, events: Ev[], order: number[], dups: number[], batch: number) {
  const store = make({ timeframe: parseTimeframe("1m"), retainBuckets: 1_000_000 });
  const stream = events.map((e, i) => ({ e, k: order[i] ?? 0 }));
  for (const d of dups) stream.push({ e: events[d]!, k: (order[d] ?? 0) + 1e-9 });
  stream.sort((a, b) => a.k - b.k);
  for (let i = 0; i < stream.length; i += batch) {
    const chunk = stream.slice(i, i + batch).map((s) => s.e);
    const ticks = chunk.flatMap((e) => (e.kind === "tick" ? [e.tick] : []));
    const bars = chunk.flatMap((e) => (e.kind === "bar" ? [e.update] : []));
    // Within a chunk, alternate which kind goes first to vary interleaving.
    if (i % 2 === 0) {
      store.applyTicks(ticks);
      store.mergeBars(bars);
    } else {
      store.mergeBars(bars);
      store.applyTicks(ticks);
    }
  }
  return store;
}

/**
 * Independent oracle: group the raw input set by bucket and resolve each bucket directly with the
 * spec function. No store code is involved, so a store bug cannot hide in its own baseline.
 */
function oracle(events: Ev[]): unknown[][] {
  const tf = parseTimeframe("1m");
  const groups = new Map<number, { finals: FinalInput[]; snapshots: SnapshotInput[]; ticks: Map<string, Tick> }>();
  const g = (t: number) => {
    let x = groups.get(t);
    if (!x) groups.set(t, (x = { finals: [], snapshots: [], ticks: new Map() }));
    return x;
  };
  for (const e of events) {
    if (e.kind === "tick") g(alignTime(Math.floor(e.tick.ts / 1000), tf)).ticks.set(tickIdentity(e.tick), e.tick);
    else if (e.update.authority === "final") g(e.update.bar.t).finals.push({ bar: e.update.bar, rev: e.update.asOf ?? 0 });
    else {
      const asOf = e.update.asOf as number;
      g(e.update.bar.t).snapshots.push({ bar: e.update.bar, asOf, cutoff: asOf - SNAPSHOT_CUTOFF_SLACK_MS });
    }
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, x]) => resolveBucket({ t, finals: x.finals, snapshots: x.snapshots, ticks: [...x.ticks.values()] }))
    .filter((c) => c !== null)
    .map((c) => cellToWire(c!));
}

const inOrder = (events: Ev[]) => events.map((_, i) => i / Math.max(1, events.length));

describe.each(IMPLEMENTATIONS)("%s merge properties", (_name, make) => {
  it("converges to the same bars for any arrival order, duplication and batching", () => {
    fc.assert(
      fc.property(
        eventsArb.chain((events) => fc.tuple(fc.constant(events), deliveryArb(events))),
        ([events, d]) => {
          const reference = deliver(make, events, inOrder(events), [], 1);
          const shuffled = deliver(make, events, d.order, d.dups, d.batch);
          expect(shuffled.slice(0, shuffled.length).map(cellToWire)).toEqual(
            reference.slice(0, reference.length).map(cellToWire),
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it("matches the independent oracle (spec applied to the grouped input set)", () => {
    fc.assert(
      fc.property(
        eventsArb.chain((events) => fc.tuple(fc.constant(events), deliveryArb(events))),
        ([events, d]) => {
          const s = deliver(make, events, d.order, d.dups, d.batch);
          expect(s.slice(0, s.length).map(cellToWire)).toEqual(oracle(events));
        },
      ),
      { numRuns: 300 },
    );
  });

  it("is idempotent: delivering everything twice changes nothing", () => {
    fc.assert(
      fc.property(eventsArb, (events) => {
        const once = deliver(make, events, inOrder(events), [], 3);
        const twice = deliver(make, [...events, ...events], inOrder([...events, ...events]), [], 3);
        expect(twice.slice(0, twice.length).map(cellToWire)).toEqual(once.slice(0, once.length).map(cellToWire));
      }),
      { numRuns: 200 },
    );
  });

  it("keeps OHLC invariants: l <= min(o, c) <= max(o, c) <= h, times strictly ascending", () => {
    fc.assert(
      fc.property(eventsArb, (events) => {
        const s = deliver(make, events, inOrder(events), [], 2);
        let prev = -Infinity;
        for (const b of s.slice(0, s.length)) {
          expect(b.t).toBeGreaterThan(prev);
          prev = b.t;
          expect(b.l).toBeLessThanOrEqual(Math.min(b.o, b.c));
          expect(b.h).toBeGreaterThanOrEqual(Math.max(b.o, b.c));
        }
      }),
      { numRuns: 200 },
    );
  });
});
