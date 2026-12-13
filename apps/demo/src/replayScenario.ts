/**
 * Deterministic recorded BTC/USD 1m Replay scenario for D1 (Integrity Overlay).
 *
 * Uses ONLY @tape-b-bars/canvas public exports. Keeps replay completely separate
 * from the genuine Live tab and computes an independent fixture oracle digest
 * (with exact flags-inclusive FNV-1a verification) so convergence can read
 * `diverged ✗` during the missing minute and `repaired ✓` once the delayed
 * backfill lands.
 */
import {
  alignTime,
  type Bar,
  BarFlag,
  type ChartApi,
  type ChartDigest,
  parseTimeframe,
  type SeriesDescriptor,
  type SeriesKey,
  type Tick,
} from "@tape-b-bars/canvas";

export const REPLAY_SERIES: SeriesDescriptor = {
  symbol: "BTC/USD",
  timeframe: "1m",
  priceFormat: { precision: 2, minMove: 0.01 },
  session: "24x7",
  hasVolume: false,
};

export interface ReplayFixture {
  readonly baseFrom: number;
  readonly baseTo: number;
  readonly absentSlot: number;
  readonly noTradesSlot: number;
  readonly tMinus2: number;
  readonly tMinus1: number;
  readonly tPlus0: number;
  readonly basePart1: readonly Bar[];
  readonly basePart2: readonly Bar[];
  readonly basePart3: readonly Bar[];
  readonly ticksTMinus2: readonly Tick[];
  readonly ticksTPlus0: readonly Tick[];
  readonly finalTMinus2: Bar;
  readonly finalTMinus1: Bar;
  readonly finalTPlus0: Bar;
  readonly oracleTailDigest: Omit<ChartDigest, "key">;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function makeBar(t: number, o: number, h: number, l: number, c: number): Bar {
  return { t, o: round2(o), h: round2(h), l: round2(l), c: round2(c), v: Number.NaN };
}

function computeOracleDigest(
  from: number,
  to: number,
  expectedSlots: number,
  entries: readonly { readonly bar: Bar; readonly flags: number }[],
): Omit<ChartDigest, "key"> {
  let h = 0x811c9dc5;
  let count = 0;
  let revised = 0;
  let conflicts = 0;
  const mix = (x: number) => {
    const s = Number.isNaN(x) ? "n" : String(x);
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    h = Math.imul(h ^ 0x7c, 0x01000193) >>> 0;
  };
  for (const e of entries) {
    const c = e.bar;
    if (c.t < from || c.t > to) continue;
    count++;
    if (e.flags & BarFlag.REVISED) revised++;
    if (e.flags & BarFlag.CONFLICT) conflicts++;
    mix(c.t);
    mix(c.o);
    mix(c.h);
    mix(c.l);
    mix(c.c);
    mix(Number.isNaN(c.v) ? Number.NaN : Number(c.v.toPrecision(10)));
    mix(e.flags);
  }
  return {
    from,
    to,
    expectedSlots,
    bars: count,
    missingSlots: Math.max(0, expectedSlots - count),
    revised,
    conflicts,
    hash: h.toString(16).padStart(8, "0"),
  };
}

export function buildReplayFixture(nowMs = Date.now()): ReplayFixture {
  const tf = parseTimeframe("1m");
  const tPlus0 = alignTime(Math.floor(nowMs / 1000), tf) - 60;
  const tMinus1 = tPlus0 - 60;
  const tMinus2 = tPlus0 - 120;
  const baseFrom = tPlus0 - 58 * 60;
  const baseTo = tPlus0 - 3 * 60;
  const absentSlot = tPlus0 - 18 * 60;
  const noTradesSlot = tPlus0 - 10 * 60;

  const basePart1: Bar[] = [];
  const basePart2: Bar[] = [];
  const basePart3: Bar[] = [];

  let price = 94120.0;
  for (let i = 0; i < 56; i++) {
    const t = baseFrom + i * 60;
    const wave = Math.sin(i * 0.42) * 38 + Math.cos(i * 0.19) * 22;
    const delta = ((i % 5) - 2) * 14 + wave * 0.35;
    const o = price;
    const c = o + delta;
    const h = Math.max(o, c) + 18 + (i % 4) * 5;
    const l = Math.min(o, c) - 16 - ((i + 1) % 3) * 6;
    price = c;
    if (t === absentSlot || t === noTradesSlot) continue;
    const bar = makeBar(t, o, h, l, c);
    if (t < absentSlot) basePart1.push(bar);
    else if (t < noTradesSlot) basePart2.push(bar);
    else basePart3.push(bar);
  }

  // T-2: normal bar built from ticks that agree with final bar
  const o2 = round2(price);
  const ticksTMinus2: Tick[] = [
    { ts: (tMinus2 + 5) * 1000, p: o2, seq: 1 },
    { ts: (tMinus2 + 18) * 1000, p: round2(o2 + 26), seq: 2 },
    { ts: (tMinus2 + 34) * 1000, p: round2(o2 - 14), seq: 3 },
    { ts: (tMinus2 + 52) * 1000, p: round2(o2 + 18), seq: 4 },
  ];
  const finalTMinus2 = makeBar(tMinus2, o2, o2 + 26, o2 - 14, o2 + 18);

  // T-1: withheld completely from stream, later repaired by backfill
  const o1 = round2(o2 + 18);
  const finalTMinus1 = makeBar(tMinus1, o1, o1 + 42, o1 - 19, o1 + 31);

  // T+0: live ticks finish lower, authoritative final revises close higher
  const o0 = round2(o1 + 31);
  const liveClose0 = round2(o0 - 44);
  const finalClose0 = round2(o0 + 135);
  const ticksTPlus0: Tick[] = [
    { ts: (tPlus0 + 4) * 1000, p: o0, seq: 5 },
    { ts: (tPlus0 + 19) * 1000, p: round2(o0 + 24), seq: 6 },
    { ts: (tPlus0 + 38) * 1000, p: round2(o0 - 52), seq: 7 },
    { ts: (tPlus0 + 54) * 1000, p: liveClose0, seq: 8 },
  ];
  const finalTPlus0 = makeBar(tPlus0, o0, o0 + 148, o0 - 52, finalClose0);

  const oracleTailDigest = computeOracleDigest(tMinus2, tPlus0, 3, [
    { bar: finalTMinus2, flags: BarFlag.FINAL | BarFlag.TICKS },
    { bar: finalTMinus1, flags: BarFlag.FINAL },
    { bar: finalTPlus0, flags: BarFlag.FINAL | BarFlag.TICKS | BarFlag.REVISED },
  ]);

  return {
    baseFrom,
    baseTo,
    absentSlot,
    noTradesSlot,
    tMinus2,
    tMinus1,
    tPlus0,
    basePart1,
    basePart2,
    basePart3,
    ticksTMinus2,
    ticksTPlus0,
    finalTMinus2,
    finalTMinus1,
    finalTPlus0,
    oracleTailDigest,
  };
}

export interface ReplayController {
  start(backfillDelayMs: number): void;
  stop(): void;
}

export interface ReplayCallbacks {
  onPhase(text: string): void;
  onDigest(verdict: "diverged" | "repaired" | "idle", detail: string): void;
}

export function runReplayScenario(
  chart: ChartApi,
  cb: ReplayCallbacks,
  nowMs = Date.now(),
): ReplayController {
  const timers: number[] = [];
  let clearPending: (() => void) | null = null;
  let stopped = false;

  const schedule = (ms: number, fn: () => void): void => {
    const id = window.setTimeout(() => {
      if (!stopped) fn();
    }, ms);
    timers.push(id);
  };

  function cleanup(): void {
    stopped = true;
    for (const id of timers) window.clearTimeout(id);
    timers.length = 0;
    if (clearPending !== null) {
      clearPending();
      clearPending = null;
    }
  }

  return {
    start(backfillDelayMs: number): void {
      stopped = false;
      const fx = buildReplayFixture(nowMs);
      let loadedInitial = false;
      const unsub = chart.on("needData", (ev) => {
        if (loadedInitial || ev.reason !== "initial") return;
        loadedInitial = true;
        const asOf = Date.now();
        // Load history in 3 coverage segments to demonstrate absent-in-source & no-trades cleanly
        chart.mergeHistory(ev.key, {
          bars: fx.basePart1,
          asOf,
          coverage: { from: fx.baseFrom, to: fx.absentSlot },
          absentMeans: "unknown",
        });
        chart.mergeHistory(ev.key, {
          bars: fx.basePart2,
          asOf,
          coverage: { from: fx.absentSlot + 60, to: fx.noTradesSlot },
          absentMeans: "no-trades",
        });
        chart.mergeHistory(ev.key, {
          bars: fx.basePart3,
          asOf,
          coverage: { from: fx.noTradesSlot + 60, to: fx.baseTo },
          absentMeans: "unknown",
        });
      });

      chart.setTransportState("live");
      chart.setSourceStatus({ simulated: true, marketOpen: true });
      const key: SeriesKey = chart.setSeries(REPLAY_SERIES);
      unsub();

      // Phase 1: push T-2 ticks, WITHHOLD T-1 full minute, push T+0 provisional ticks
      chart.pushTicks(key, fx.ticksTMinus2);
      chart.pushTicks(key, fx.ticksTPlus0);
      chart.mergeHistory(key, {
        bars: [fx.finalTMinus2],
        asOf: Date.now(),
        coverage: { from: fx.tMinus2, to: fx.tMinus2 },
        absentMeans: "unknown",
      });

      const dBefore = chart.digest(key, fx.tMinus2, fx.tPlus0);
      cb.onPhase(`Missing minute withheld at ${new Date(fx.tMinus1 * 1000).toISOString().slice(11, 16)} UTC — backfill queued`);
      if (dBefore) {
        cb.onDigest(
          "diverged",
          `diverged ✗ (${dBefore.bars}/${fx.oracleTailDigest.expectedSlots} bars, missing=${dBefore.missingSlots}, hash ${dBefore.hash} != ${fx.oracleTailDigest.hash})`,
        );
      }

      // Phase 2: mark T-1 pending ("backfilling") after short pause so "missing" state is clearly visible first
      const markAtMs = Math.min(800, Math.round(backfillDelayMs * 0.15));
      schedule(markAtMs, () => {
        clearPending = chart.markPending(key, fx.tMinus1, fx.tMinus1);
        const remainSec = Math.max(1, Math.round(backfillDelayMs / 1000));
        cb.onPhase(`Gap pending ("backfilling") · delayed backfill lands in ~${remainSec}s...`);
      });

      // Phase 3: delayed backfill lands -> repairs T-1 AND revises T+0
      schedule(markAtMs + backfillDelayMs, () => {
        if (clearPending !== null) {
          clearPending();
          clearPending = null;
        }
        chart.mergeHistory(key, {
          bars: [fx.finalTMinus1, fx.finalTPlus0],
          asOf: Date.now(),
          coverage: { from: fx.tMinus1, to: fx.tPlus0 },
          absentMeans: "unknown",
        });

        const dAfter = chart.digest(key, fx.tMinus2, fx.tPlus0);
        const matches =
          dAfter !== null &&
          dAfter.bars === fx.oracleTailDigest.bars &&
          dAfter.expectedSlots === fx.oracleTailDigest.expectedSlots &&
          dAfter.missingSlots === 0 &&
          dAfter.revised === fx.oracleTailDigest.revised &&
          dAfter.conflicts === fx.oracleTailDigest.conflicts &&
          dAfter.hash === fx.oracleTailDigest.hash;

        if (matches && dAfter) {
          cb.onPhase("Repaired ✓ — missing minute backfilled & last bar marked REVISED (hover to compare live vs final OHLC)");
          cb.onDigest(
            "repaired",
            `repaired ✓ (${dAfter.bars}/${dAfter.expectedSlots} bars, missing=0, revised=${dAfter.revised}, hash ${dAfter.hash})`,
          );
        } else {
          cb.onPhase("Repair completed with digest mismatch");
          cb.onDigest(
            "diverged",
            `diverged ✗ (got ${dAfter?.hash ?? "null"} vs expected ${fx.oracleTailDigest.hash})`,
          );
        }
      });
    },
    stop: cleanup,
  };
}
