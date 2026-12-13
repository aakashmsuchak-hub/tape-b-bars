// Independent review of tape-b-bars PR #1 at ff5f991.
// Copy into packages/core/test/ and run npm test -- pr1-review.test.ts.
// These assertions express proposed regression criteria. All four fail on that commit.
import { it, expect } from "vitest";
import { BarFlag, ReferenceSeriesStore, parseTimeframe, type Bar, type Tick } from "../src/index.js";

const t = 1_797_148_800;
const makeStore = () => new ReferenceSeriesStore({timeframe: parseTimeframe("1m"), retainBuckets: 2});
const tick = (minute: number, p: number): Tick => ({ts: (t + minute * 60 + 1) * 1000, p});
const bar = (minute: number, c: number): Bar => ({t: t + minute * 60, o:c, h:c, l:c, c, v:NaN});

it("keeps REVISED after compaction and replay of the identical final", () => {
  const s = makeStore();
  const final = {bar: bar(0, 101), authority: "final"} as const;
  s.applyTicks([tick(0, 100)]);
  s.mergeBars([final]);
  expect(s.first()!.flags & BarFlag.REVISED).toBe(BarFlag.REVISED);
  s.applyTicks([tick(1, 102), tick(2, 103)]);
  const before = s.first();
  s.mergeBars([final]);
  expect(s.first()).toEqual(before);
});

it("applies the late-tick rule when history advanced the retention window", () => {
  const s = makeStore();
  s.applyTicks([tick(0, 100)]);
  s.mergeBars([1, 2].map(i => ({bar:bar(i, 102), authority:"final"})));
  s.applyTicks([{ts:(t + 5) * 1000, p:900}]);
  expect(s.first()!.c).toBe(100);
  expect(s.stats.ticksLateDropped).toBe(1);
});

it("meets the exact permutation guarantee for non-integer volume too", () => {
  const ticks = [0.1, 0.2, 0.3].map((size, seq) => ({...tick(0, 100), size, seq}));
  const a = makeStore(), b = makeStore();
  a.applyTicks(ticks);
  b.applyTicks([...ticks].reverse());
  expect(a.first()!.v).toBe(b.first()!.v);
});

it("invalidates the previous view when setHistory clears a nonempty series", () => {
  const s = makeStore();
  const prior = s.setHistory([bar(0, 100)]);
  const change = s.setHistory([]);
  expect(s.length).toBe(0);
  expect(change.revision).toBeGreaterThan(prior.revision);
});
