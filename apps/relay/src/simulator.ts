import {
  type Bar,
  type BarMsg,
  bucketsBetween,
  type HistoryResponse,
  parseTimeframe,
  ReferenceSeriesStore,
  type StatusMsg,
  type Tick,
  type Timeframe,
  alignTime,
  bucketEnd,
} from "@tape-b-bars/core";

export interface SimTickEvent {
  readonly sym: string;
  readonly ts: number;
  readonly p: number;
  readonly size?: number;
}

export interface SimulatorCallbacks {
  readonly onTick: (tick: SimTickEvent) => void;
  readonly onBar: (bar: BarMsg) => void;
  readonly onStatus: (status: StatusMsg) => void;
}

export interface SimulatorOptions {
  readonly symbols?: readonly string[];
  readonly tickIntervalMs?: number;
  readonly clock?: () => number;
  readonly historyBars1m?: number;
  readonly forceEquityClosed?: boolean;
}

export interface DigestResult {
  readonly sym: string;
  readonly tf: string;
  readonly from: number;
  readonly to: number;
  readonly expectedSlots: number;
  readonly bars: number;
  readonly missingSlots: number;
  readonly revised: number;
  readonly conflicts: number;
  readonly hash: string;
  readonly simulated: boolean;
}

interface SymbolMeta {
  readonly symbol: string;
  readonly assetClass: "crypto" | "forex" | "equity";
  readonly pricePrecision: number;
  readonly basePrice: number;
  readonly hasVolume: boolean;
}

const KNOWN_META: Record<string, SymbolMeta> = {
  "BTC/USD": { symbol: "BTC/USD", assetClass: "crypto", pricePrecision: 2, basePrice: 94250, hasVolume: false },
  "ETH/USD": { symbol: "ETH/USD", assetClass: "crypto", pricePrecision: 2, basePrice: 3420, hasVolume: false },
  "EUR/USD": { symbol: "EUR/USD", assetClass: "forex", pricePrecision: 5, basePrice: 1.0842, hasVolume: false },
  AAPL: { symbol: "AAPL", assetClass: "equity", pricePrecision: 2, basePrice: 246.8, hasVolume: true },
};

const PRECOMPUTED_TIMEFRAMES = ["1m", "5m", "15m", "1h"] as const;

const NY_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const nyHourOpenCache = new Map<number, { weekday: string; hour: number; minuteBase: number }>();

function getNyParts(ms: number): { weekday: string; hour: number; minute: number } {
  const hourBucket = Math.floor(ms / 3_600_000);
  const minuteInHour = Math.floor((ms % 3_600_000) / 60_000);
  let cached = nyHourOpenCache.get(hourBucket);
  if (!cached) {
    const parts = NY_FORMATTER.formatToParts(new Date(hourBucket * 3_600_000));
    let weekday = "";
    let hour = 0;
    let minuteBase = 0;
    for (const part of parts) {
      if (part.type === "weekday") weekday = part.value;
      else if (part.type === "hour") hour = Number(part.value);
      else if (part.type === "minute") minuteBase = Number(part.value);
    }
    cached = { weekday, hour, minuteBase };
    if (nyHourOpenCache.size > 4096) nyHourOpenCache.clear();
    nyHourOpenCache.set(hourBucket, cached);
  }
  const totalMin = cached.minuteBase + minuteInHour;
  return {
    weekday: cached.weekday,
    hour: cached.hour + Math.floor(totalMin / 60),
    minute: totalMin % 60,
  };
}

export function isUsEquityOpen(ms: number): boolean {
  const { weekday, hour, minute } = getNyParts(ms);
  if (weekday === "Sat" || weekday === "Sun") return false;
  const mins = hour * 60 + minute;
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

function hashString(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function unitNoise(seed: number, step: number): number {
  let x = (seed ^ Math.imul(step, 0x9e3779b1)) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x / 4294967296;
}

function roundPrice(value: number, precision: number): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

function resolveSymbolMeta(sym: string): SymbolMeta {
  const known = KNOWN_META[sym];
  if (known) return known;
  const isSlash = sym.includes("/");
  const isForex = isSlash && !sym.startsWith("BTC") && !sym.startsWith("ETH") && !sym.startsWith("SOL");
  return {
    symbol: sym,
    assetClass: isSlash ? (isForex ? "forex" : "crypto") : "equity",
    pricePrecision: isForex ? 5 : 2,
    basePrice: isForex ? 1.1 : 100,
    hasVolume: !isSlash,
  };
}

function deterministicPriceAt(meta: SymbolMeta, unixSec: number): number {
  const seed = hashString(meta.symbol);
  const phase = ((seed % 1000) / 1000) * Math.PI * 2;
  const volScale =
    meta.assetClass === "crypto" ? 0.02 : meta.assetClass === "equity" ? 0.014 : 0.004;

  const tDays = unixSec / 86400;
  const macro = Math.sin(tDays * 0.21 + phase) * 0.65 + Math.cos(tDays * 0.07 + phase * 1.7) * 0.55;
  const swing = Math.sin(tDays * 1.8 + phase * 0.5) * 0.35 + Math.cos(tDays * 5.2 + phase) * 0.18;
  const intra = Math.sin((unixSec / 3600) * 1.4 + phase) * 0.09 + Math.sin((unixSec / 300) * 0.8 + phase) * 0.035;
  const microStep = Math.floor(unixSec / 60);
  const frac = (((unixSec % 60) + 60) % 60) / 60;
  const n0 = (unitNoise(seed, microStep) - 0.5) * 0.04;
  const n1 = (unitNoise(seed, microStep + 1) - 0.5) * 0.04;
  const micro = n0 + (n1 - n0) * frac;

  return meta.basePrice * Math.exp((macro + swing + intra + micro) * volScale);
}

interface SymbolState {
  readonly meta: SymbolMeta;
  readonly seed: number;
  readonly closed1m: Map<number, Bar>;
  readonly finalStores: Map<string, ReferenceSeriesStore>;
  readonly rawStores: Map<string, ReferenceSeriesStore>;
  earliest1mT: number;
  current1mT: number;
  lastPrice: number;
  tickSeq: number;
  lastMarketOpen: boolean | null;
}

export class MarketSimulator {
  readonly #clock: () => number;
  readonly #tickIntervalMs: number;
  readonly #callbacks: SimulatorCallbacks;
  readonly #forceEquityClosed: boolean | undefined;
  readonly #symbols = new Map<string, SymbolState>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #tickCounter = 0;

  constructor(callbacks: SimulatorCallbacks, opts: SimulatorOptions = {}) {
    this.#callbacks = callbacks;
    this.#clock = opts.clock ?? (() => Date.now());
    this.#tickIntervalMs = Math.max(10, opts.tickIntervalMs ?? 1000);
    this.#forceEquityClosed = opts.forceEquityClosed;

    const symbolList = opts.symbols ?? ["BTC/USD", "ETH/USD", "AAPL", "EUR/USD"];
    const historyCount = Math.max(1, opts.historyBars1m ?? 720);
    const nowMs = this.#clock();

    for (const sym of symbolList) {
      const state = this.#initSymbol(sym, historyCount, nowMs);
      this.#symbols.set(sym, state);
    }
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      this.step(this.#clock());
    }, this.#tickIntervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  getStatus(sym: string, nowMs = this.#clock()): StatusMsg {
    const state = this.#symbols.get(sym);
    if (!state) {
      return { type: "status", sym, state: "live" };
    }
    const open = this.#isSymbolOpen(state.meta, nowMs);
    if (!open) {
      return {
        type: "status",
        sym,
        state: "market_closed",
        reason: "US equity market closed (09:30-16:00 ET)",
      };
    }
    return { type: "status", sym, state: "live" };
  }

  step(nowMs = this.#clock()): void {
    this.#tickCounter++;
    const cur1mT = Math.floor(nowMs / 60_000) * 60;

    for (const state of this.#symbols.values()) {
      // 1. Roll over and close any completed buckets up to cur1mT - 60
      if (cur1mT > state.current1mT) {
        this.#closeRolloverBuckets(state, cur1mT, nowMs);
        state.current1mT = cur1mT;
      }

      // 2. Market status transitions
      const open = this.#isSymbolOpen(state.meta, nowMs);
      if (!open) {
        if (state.lastMarketOpen !== false) {
          state.lastMarketOpen = false;
          this.#callbacks.onStatus({
            type: "status",
            sym: state.meta.symbol,
            state: "market_closed",
            reason: "US equity market closed (09:30-16:00 ET)",
          });
        }
        continue;
      }

      if (state.lastMarketOpen === false) {
        state.lastMarketOpen = true;
        this.#callbacks.onStatus({
          type: "status",
          sym: state.meta.symbol,
          state: "live",
        });
      } else if (state.lastMarketOpen === null) {
        state.lastMarketOpen = true;
      }

      // 3. Emit realistic live tick
      const tick = this.#nextLiveTick(state, nowMs);
      const internalTick: Tick = {
        ts: tick.ts,
        p: tick.p,
        seq: ++state.tickSeq,
        ...(tick.size !== undefined ? { size: tick.size } : {}),
      };

      for (const rawStore of state.rawStores.values()) {
        rawStore.applyTicks([internalTick]);
      }

      this.#callbacks.onTick(tick);
    }
  }

  getHistory(
    sym: string,
    tfStr: string,
    fromSec: number,
    toSec: number,
    limit: number,
    nowMs = this.#clock(),
  ): HistoryResponse {
    const tf = parseTimeframe(tfStr);
    const state = this.#symbols.get(sym);
    const alignedFrom = alignTime(fromSec, tf);
    const alignedTo = alignTime(toSec, tf);

    if (!state) {
      return {
        sym,
        tf: tfStr,
        asOf: nowMs,
        absentMeans: "unknown",
        coverage: { from: alignedFrom, to: alignedTo },
        bars: [],
        exhausted: true,
      };
    }

    const finalStore = this.#ensureStore(state, tfStr, tf, false);
    const rawStore = this.#ensureStore(state, tfStr, tf, true);

    const byTime = new Map<number, Bar>();

    const collectFromStore = (store: ReferenceSeriesStore) => {
      const startIdx = Math.max(0, store.floorIndex(alignedFrom - 1) + 1);
      for (let i = startIdx; i < store.length; i++) {
        const cell = store.at(i);
        if (!cell) continue;
        if (cell.t > alignedTo) break;
        if (cell.t >= alignedFrom) {
          byTime.set(cell.t, {
            t: cell.t,
            o: cell.o,
            h: cell.h,
            l: cell.l,
            c: cell.c,
            v: cell.v,
          });
        }
      }
    };

    // Prefer finalStore for closed bars, and overlay rawStore only for open buckets (t >= curBucketOpen)
    const curBucketOpen = alignTime(Math.floor(nowMs / 1000), tf);
    collectFromStore(finalStore);
    if (alignedTo >= curBucketOpen) {
      const startIdx = Math.max(0, rawStore.floorIndex(curBucketOpen - 1) + 1);
      for (let i = startIdx; i < rawStore.length; i++) {
        const cell = rawStore.at(i);
        if (!cell) continue;
        if (cell.t > alignedTo) break;
        if (cell.t >= curBucketOpen && cell.t >= alignedFrom && !byTime.has(cell.t)) {
          byTime.set(cell.t, {
            t: cell.t,
            o: cell.o,
            h: cell.h,
            l: cell.l,
            c: cell.c,
            v: cell.v,
          });
        }
      }
    }

    const sortedTimes = Array.from(byTime.keys()).sort((a, b) => a - b);
    const clampedLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
    const hitLimit = sortedTimes.length > clampedLimit;
    const selectedTimes = hitLimit ? sortedTimes.slice(sortedTimes.length - clampedLimit) : sortedTimes;

    const bars: (readonly [number, number, number, number, number, number | null])[] = selectedTimes.map((t) => {
      const b = byTime.get(t)!;
      return [b.t, b.o, b.h, b.l, b.c, Number.isNaN(b.v) ? null : b.v];
    });

    const coverage =
      hitLimit && bars.length > 0
        ? { from: bars[0]![0], to: Math.max(bars[0]![0], alignedTo) }
        : { from: alignedFrom, to: alignedTo };

    const earliestBucket = alignTime(state.earliest1mT, tf);
    const exhausted = !hitLimit && alignedFrom <= earliestBucket;

    return {
      sym,
      tf: tfStr,
      asOf: nowMs,
      absentMeans: "unknown",
      coverage,
      bars,
      exhausted,
    };
  }

  getDigest(sym: string, tfStr: string, fromSec: number, toSec: number): DigestResult {
    const tf = parseTimeframe(tfStr);
    const alignedFrom = alignTime(fromSec, tf);
    const alignedTo = alignTime(toSec, tf);
    const expectedSlots = alignedTo >= alignedFrom ? bucketsBetween(alignedFrom, alignedTo, tf) + 1 : 0;

    const state = this.#symbols.get(sym);
    if (!state) {
      const emptyStore = new ReferenceSeriesStore({ timeframe: tf });
      const d = emptyStore.digest(alignedFrom, alignedTo);
      return {
        sym,
        tf: tfStr,
        from: alignedFrom,
        to: alignedTo,
        expectedSlots,
        bars: d.count,
        missingSlots: expectedSlots,
        revised: d.revised,
        conflicts: d.conflicts,
        hash: d.hash,
        simulated: true,
      };
    }

    const finalStore = this.#ensureStore(state, tfStr, tf, false);
    const d = finalStore.digest(alignedFrom, alignedTo);
    return {
      sym,
      tf: tfStr,
      from: alignedFrom,
      to: alignedTo,
      expectedSlots,
      bars: d.count,
      missingSlots: Math.max(0, expectedSlots - d.count),
      revised: d.revised,
      conflicts: d.conflicts,
      hash: d.hash,
      simulated: true,
    };
  }

  #isSymbolOpen(meta: SymbolMeta, nowMs: number): boolean {
    if (meta.assetClass !== "equity") return true;
    if (this.#forceEquityClosed !== undefined) return !this.#forceEquityClosed;
    return isUsEquityOpen(nowMs);
  }

  #initSymbol(sym: string, historyCount: number, nowMs: number): SymbolState {
    const meta = resolveSymbolMeta(sym);
    const seed = hashString(meta.symbol);
    const cur1mT = Math.floor(nowMs / 60_000) * 60;

    // Collect `historyCount` closed 1m bucket opens ending before `cur1mT`.
    const times1m: number[] = new Array(historyCount);
    if (meta.assetClass === "equity") {
      let cursor = cur1mT - 60;
      let idx = historyCount - 1;
      let safety = 0;
      while (idx >= 0 && safety < 200_000) {
        if (isUsEquityOpen(cursor * 1000)) {
          times1m[idx] = cursor;
          idx--;
        }
        cursor -= 60;
        safety++;
      }
      if (idx >= 0) {
        // Fallback fill if ever needed
        while (idx >= 0) {
          times1m[idx] = cursor;
          cursor -= 60;
          idx--;
        }
      }
    } else {
      for (let i = 0; i < historyCount; i++) {
        times1m[i] = cur1mT - (historyCount - i) * 60;
      }
    }

    const closed1m = new Map<number, Bar>();
    const bars1m: Bar[] = [];
    let prevClose: number | null = null;
    let prevTime: number | null = null;

    for (let i = 0; i < times1m.length; i++) {
      const t = times1m[i]!;
      const bar = this.#synthesize1mBar(meta, seed, t, prevClose, prevTime !== null && t - prevTime === 60);
      closed1m.set(t, bar);
      bars1m.push(bar);
      prevClose = bar.c;
      prevTime = t;
    }

    const finalStores = new Map<string, ReferenceSeriesStore>();
    const rawStores = new Map<string, ReferenceSeriesStore>();
    const earliest1mT = bars1m.length > 0 ? bars1m[0]!.t : cur1mT;

    for (const tfStr of PRECOMPUTED_TIMEFRAMES) {
      const tf = parseTimeframe(tfStr);
      const finalStore = new ReferenceSeriesStore({ timeframe: tf, retainBuckets: 64 });
      const rawStore = new ReferenceSeriesStore({ timeframe: tf, retainBuckets: 64 });

      if (tfStr === "1m") {
        finalStore.setHistory(bars1m, nowMs);
        rawStore.setHistory(bars1m, nowMs);
      } else {
        const { closed, forming } = this.#aggregateFrom1m(meta, bars1m, tf, earliest1mT, cur1mT);
        finalStore.setHistory(closed, nowMs);
        rawStore.setHistory(closed, nowMs);
        if (forming) {
          rawStore.mergeBars([{ bar: forming, authority: "snapshot", asOf: nowMs, cutoff: nowMs }]);
        }
      }

      finalStores.set(tfStr, finalStore);
      rawStores.set(tfStr, rawStore);
    }

    return {
      meta,
      seed,
      closed1m,
      finalStores,
      rawStores,
      earliest1mT,
      current1mT: cur1mT,
      lastPrice: prevClose ?? meta.basePrice,
      tickSeq: 0,
      lastMarketOpen: this.#isSymbolOpen(meta, nowMs) ? true : false,
    };
  }

  #synthesize1mBar(
    meta: SymbolMeta,
    seed: number,
    t: number,
    prevClose: number | null,
    contiguous: boolean,
  ): Bar {
    const p = meta.pricePrecision;
    const minUnit = 10 ** -p;
    const stepIdx = Math.floor(t / 60);
    const targetClose = roundPrice(Math.max(minUnit, deterministicPriceAt(meta, t + 60)), p);
    const rawOpen =
      contiguous && prevClose !== null
        ? prevClose
        : roundPrice(Math.max(minUnit, deterministicPriceAt(meta, t)), p);

    const o = rawOpen;
    const c = targetClose;
    const bodySpan = Math.abs(c - o);
    const volScale =
      meta.assetClass === "crypto" ? 0.0014 : meta.assetClass === "equity" ? 0.0011 : 0.00045;
    const baseWick = Math.max(minUnit, o * volScale);
    const wickUp = roundPrice(baseWick * (0.2 + unitNoise(seed, stepIdx * 3 + 1) * 1.4), p);
    const wickDown = roundPrice(baseWick * (0.2 + unitNoise(seed, stepIdx * 3 + 2) * 1.4), p);

    const h = roundPrice(Math.max(o, c) + wickUp + bodySpan * 0.05, p);
    const l = roundPrice(Math.max(minUnit, Math.min(o, c) - wickDown - bodySpan * 0.05), p);
    const v = meta.hasVolume
      ? Math.round(12_000 * (0.35 + unitNoise(seed, stepIdx * 3 + 3) * 2.1))
      : Number.NaN;

    return { t, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c, v };
  }

  #aggregateFrom1m(
    meta: SymbolMeta,
    bars1m: readonly Bar[],
    tf: Timeframe,
    earliest1mT: number,
    cur1mT: number,
  ): { closed: Bar[]; forming: Bar | null } {
    const groups = new Map<number, Bar[]>();
    for (const b of bars1m) {
      const bucketT = alignTime(b.t, tf);
      let list = groups.get(bucketT);
      if (!list) {
        list = [];
        groups.set(bucketT, list);
      }
      list.push(b);
    }

    const sortedBuckets = Array.from(groups.keys()).sort((a, b) => a - b);
    const closed: Bar[] = [];
    let forming: Bar | null = null;

    // For 24x7/24x5, skip partial leading bucket if earliest1mT landed after bucket open.
    // For equities, keep the leading bucket if the minute before earliest1mT was market-closed.
    const leadingPartial =
      meta.assetClass === "equity"
        ? earliest1mT > alignTime(earliest1mT, tf) && isUsEquityOpen((earliest1mT - 60) * 1000)
        : earliest1mT > alignTime(earliest1mT, tf);

    for (let i = 0; i < sortedBuckets.length; i++) {
      const bt = sortedBuckets[i]!;
      if (i === 0 && leadingPartial) continue;
      const list = groups.get(bt)!;
      const agg = this.#reduceBucket(bt, list, meta.hasVolume);
      const end = bucketEnd(bt, tf);
      if (end <= cur1mT) {
        closed.push(agg);
      } else if (bt <= cur1mT && end > cur1mT) {
        forming = agg;
      }
    }

    return { closed, forming };
  }

  #reduceBucket(bucketT: number, list: readonly Bar[], hasVolume: boolean): Bar {
    const first = list[0]!;
    const last = list[list.length - 1]!;
    let h = first.h;
    let l = first.l;
    let v = hasVolume ? 0 : Number.NaN;
    for (const b of list) {
      if (b.h > h) h = b.h;
      if (b.l < l) l = b.l;
      if (hasVolume && Number.isFinite(b.v)) v += b.v;
    }
    return { t: bucketT, o: first.o, h, l, c: last.c, v };
  }

  #ensureStore(state: SymbolState, tfStr: string, tf: Timeframe, isRaw: boolean): ReferenceSeriesStore {
    const map = isRaw ? state.rawStores : state.finalStores;
    const existing = map.get(tfStr);
    if (existing) return existing;

    const bars1m = Array.from(state.closed1m.values()).sort((a, b) => a.t - b.t);
    const finalStore = new ReferenceSeriesStore({ timeframe: tf, retainBuckets: 64 });
    const rawStore = new ReferenceSeriesStore({ timeframe: tf, retainBuckets: 64 });
    const nowMs = this.#clock();
    const { closed, forming } = this.#aggregateFrom1m(
      state.meta,
      bars1m,
      tf,
      state.earliest1mT,
      state.current1mT,
    );
    finalStore.setHistory(closed, nowMs);
    rawStore.setHistory(closed, nowMs);
    if (forming) {
      rawStore.mergeBars([{ bar: forming, authority: "snapshot", asOf: nowMs, cutoff: nowMs }]);
    }
    state.finalStores.set(tfStr, finalStore);
    state.rawStores.set(tfStr, rawStore);
    return isRaw ? rawStore : finalStore;
  }

  #closeRolloverBuckets(state: SymbolState, newCur1mT: number, nowMs: number): void {
    const raw1m = state.rawStores.get("1m")!;
    const final1m = state.finalStores.get("1m")!;

    for (let b1m = state.current1mT; b1m < newCur1mT; b1m += 60) {
      if (!this.#isSymbolOpen(state.meta, b1m * 1000)) continue;

      const rawIdx = raw1m.indexOf(b1m);
      let bar1m: Bar;
      if (rawIdx >= 0) {
        const cell = raw1m.at(rawIdx)!;
        bar1m = { t: cell.t, o: cell.o, h: cell.h, l: cell.l, c: cell.c, v: cell.v };
      } else {
        bar1m = this.#synthesize1mBar(state.meta, state.seed, b1m, state.lastPrice, true);
        state.lastPrice = bar1m.c;
      }

      state.closed1m.set(b1m, bar1m);
      final1m.mergeBars([{ bar: bar1m, authority: "final", asOf: nowMs }]);
      raw1m.mergeBars([{ bar: bar1m, authority: "final", asOf: nowMs }]);

      this.#callbacks.onBar({
        type: "bar",
        sym: state.meta.symbol,
        tf: "1m",
        t: bar1m.t,
        o: bar1m.o,
        h: bar1m.h,
        l: bar1m.l,
        c: bar1m.c,
        v: bar1m.v,
        authority: "final",
        asOf: nowMs,
      });

      // Check higher timeframes closing at b1m + 60
      for (const tfStr of state.finalStores.keys()) {
        if (tfStr === "1m") continue;
        const tf = parseTimeframe(tfStr);
        const bucketOpen = alignTime(b1m, tf);
        const end = bucketEnd(bucketOpen, tf);
        if (b1m + 60 === end) {
          const constituent: Bar[] = [];
          for (let t = bucketOpen; t < end; t += 60) {
            const c = state.closed1m.get(t);
            if (c) constituent.push(c);
          }
          if (constituent.length > 0) {
            const agg = this.#reduceBucket(bucketOpen, constituent, state.meta.hasVolume);
            state.finalStores.get(tfStr)!.mergeBars([{ bar: agg, authority: "final", asOf: nowMs }]);
            state.rawStores.get(tfStr)?.mergeBars([{ bar: agg, authority: "final", asOf: nowMs }]);
            this.#callbacks.onBar({
              type: "bar",
              sym: state.meta.symbol,
              tf: tfStr,
              t: agg.t,
              o: agg.o,
              h: agg.h,
              l: agg.l,
              c: agg.c,
              v: agg.v,
              authority: "final",
              asOf: nowMs,
            });
          }
        }
      }
    }
  }

  #nextLiveTick(state: SymbolState, nowMs: number): SimTickEvent {
    const meta = state.meta;
    const p = meta.pricePrecision;
    const minUnit = 10 ** -p;
    const target = deterministicPriceAt(meta, nowMs / 1000);
    const stepIdx = Math.floor(nowMs / 250) + this.#tickCounter;
    const jitter = (unitNoise(state.seed, stepIdx) - 0.5) * 2;
    const stepVol =
      meta.assetClass === "crypto" ? 0.00035 : meta.assetClass === "equity" ? 0.00025 : 0.0001;

    const pull = (target - state.lastPrice) * 0.08;
    const rawNext = state.lastPrice + pull + state.lastPrice * stepVol * jitter;
    const nextPrice = roundPrice(Math.max(minUnit, rawNext), p);
    state.lastPrice = nextPrice;

    if (meta.hasVolume) {
      const size = Math.max(1, Math.round(50 + unitNoise(state.seed, stepIdx * 7 + 1) * 350));
      return { sym: meta.symbol, ts: nowMs, p: nextPrice, size };
    }
    return { sym: meta.symbol, ts: nowMs, p: nextPrice };
  }
}
