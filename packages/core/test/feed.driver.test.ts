import { describe, expect, it } from "vitest";
import type {
  ChartApi,
  ChartDigest,
  ChartEvents,
  ChartOptions,
  HistoryPage,
  NeedDataEvent,
  SeriesKey,
  Unsubscribe,
} from "../src/api.js";
import { createChaosSocketFactory } from "../src/feed/chaos.js";
import {
  createFeedDriver,
  type FeedDriverHost,
  type FeedSocketFactory,
  type FeedSocketHandle,
  type HistoryPageRequester,
  type HistoryRequestParams,
  historyResponseToPage,
} from "../src/feed/driver.js";
import { type ClientMsg, type HistoryResponse, PROTOCOL_VERSION, type ServerMsg } from "../src/feed/protocol.js";
import { DEFAULT_FEED_TIMINGS, type FeedTimings } from "../src/feed/session.js";
import type { Cancel, Clock, Scheduler } from "../src/host.js";
import { ReferenceSeriesStore } from "../src/series/store.js";
import { alignTime, bucketEnd, bucketsBetween, parseTimeframe, stepTime, type Timeframe } from "../src/time/timeframe.js";
import { type Bar, BarFlag, type BarUpdate, type FeedState, type SeriesDescriptor, type Tick } from "../src/types.js";

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

class ManualHost implements FeedDriverHost {
  nowMs: number;
  readonly random: () => number;
  #nextId = 1;
  #timers = new Map<number, { readonly fireAt: number; readonly cb: () => void; cancelled: boolean }>();
  #frames = new Map<number, { readonly cb: (t: number) => void; cancelled: boolean }>();

  readonly clock: Clock = {
    now: () => this.nowMs,
  };

  readonly scheduler: Scheduler;

  constructor(startMs = 1_797_148_800_000, seed = 42) {
    this.nowMs = startMs;
    this.random = makePrng(seed);
    const self = this;
    this.scheduler = {
      requestFrame: (cb) => {
        const id = this.#nextId++;
        const entry = { cb, cancelled: false };
        this.#frames.set(id, entry);
        return () => {
          if (!entry.cancelled) {
            entry.cancelled = true;
            this.#frames.delete(id);
          }
        };
      },
      setTimer: (ms, cb) => {
        const id = this.#nextId++;
        const entry = { fireAt: this.nowMs + Math.max(0, ms), cb, cancelled: false };
        this.#timers.set(id, entry);
        return () => {
          if (!entry.cancelled) {
            entry.cancelled = true;
            this.#timers.delete(id);
          }
        };
      },
      get pending(): number {
        return self.pendingCount;
      },
    };
  }

  get pendingCount(): number {
    return this.#timers.size + this.#frames.size;
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestFire = Infinity;
      for (const [id, t] of this.#timers) {
        if (!t.cancelled && t.fireAt <= target && (t.fireAt < earliestFire || (t.fireAt === earliestFire && id < (earliestId ?? Infinity)))) {
          earliestFire = t.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.#timers.get(earliestId)!;
      this.#timers.delete(earliestId);
      if (entry.cancelled) continue;
      this.nowMs = Math.max(this.nowMs, entry.fireAt);
      entry.cb();
    }
    this.nowMs = target;
  }

  async advanceAsync(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      await flushMicrotasks();
      let earliestId: number | null = null;
      let earliestFire = Infinity;
      for (const [id, t] of this.#timers) {
        if (!t.cancelled && t.fireAt <= target && (t.fireAt < earliestFire || (t.fireAt === earliestFire && id < (earliestId ?? Infinity)))) {
          earliestFire = t.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.#timers.get(earliestId)!;
      this.#timers.delete(earliestId);
      if (entry.cancelled) continue;
      this.nowMs = Math.max(this.nowMs, entry.fireAt);
      entry.cb();
    }
    this.nowMs = target;
    await flushMicrotasks();
  }
}

function createManualHost(startMs = 1_797_148_800_000, seed = 42): ManualHost {
  return new ManualHost(startMs, seed);
}

class TestChart implements ChartApi {
  readonly #host: ManualHost;
  #nextKey = 1;
  #currentKey: SeriesKey | null = null;
  #currentSeries: SeriesDescriptor | null = null;
  #currentTf: Timeframe | null = null;
  #store: ReferenceSeriesStore | null = null;
  #destroyed = false;

  readonly #listeners: { [K in keyof ChartEvents]: Set<(payload: ChartEvents[K]) => void> } = {
    crosshair: new Set(),
    viewport: new Set(),
    needData: new Set(),
    status: new Set(),
    measure: new Set(),
    stats: new Set(),
    destroy: new Set(),
  };

  readonly pendingRanges = new Map<number, { readonly key: SeriesKey; readonly from: number; readonly to: number }>();
  #nextPendingId = 1;

  readonly transportHistory: FeedState[] = [];
  readonly sourceStatusHistory: Array<{ readonly simulated?: boolean; readonly marketOpen?: boolean | null }> = [];
  readonly mergeHistoryCalls: Array<{ readonly key: SeriesKey; readonly bars: number }> = [];
  totalMarkPendingCalls = 0;
  totalClearPendingCalls = 0;

  constructor(host: ManualHost) {
    this.#host = host;
  }

  get destroyed(): boolean {
    return this.#destroyed;
  }

  get currentKey(): SeriesKey | null {
    return this.#currentKey;
  }

  get store(): ReferenceSeriesStore | null {
    return this.#store;
  }

  #emit<K extends keyof ChartEvents>(event: K, payload: ChartEvents[K]): void {
    for (const cb of [...this.#listeners[event]]) {
      cb(payload);
    }
  }

  setSeries(series: SeriesDescriptor): SeriesKey {
    if (this.#destroyed) return "dead" as SeriesKey;
    const tf = parseTimeframe(series.timeframe);
    // Intentionally opaque key that never contains symbol or timeframe.
    const key = `opaque-${this.#nextKey++}` as SeriesKey;
    this.#currentKey = key;
    this.#currentSeries = series;
    this.#currentTf = tf;
    this.#store = new ReferenceSeriesStore({ timeframe: tf, retainBuckets: 32 });
    this.pendingRanges.clear();

    const nowSec = Math.floor(this.#host.clock.now() / 1000);
    const to = alignTime(nowSec, tf);
    const from = stepTime(to, tf, -10);
    const ev: NeedDataEvent = { key, series, reason: "initial", from, to };
    this.#emit("needData", ev);
    return key;
  }

  setTimeframe(timeframe: string): SeriesKey {
    if (this.#destroyed || this.#currentSeries === null) return "dead" as SeriesKey;
    return this.setSeries({ ...this.#currentSeries, timeframe });
  }

  emitNeedData(reason: NeedDataEvent["reason"], from: number, to: number): void {
    if (this.#destroyed || this.#currentKey === null || this.#currentSeries === null) return;
    this.#emit("needData", { key: this.#currentKey, series: this.#currentSeries, reason, from, to });
  }

  replaceHistory(key: SeriesKey, bars: readonly Bar[]): void {
    if (this.#destroyed || this.#store === null) return;
    if (key !== this.#currentKey) {
      this.#store.countStale(bars.length);
      return;
    }
    this.#store.setHistory(bars);
  }

  mergeHistory(key: SeriesKey, page: HistoryPage): void {
    if (this.#destroyed || this.#store === null || this.#currentTf === null) return;
    this.mergeHistoryCalls.push({ key, bars: page.bars.length });
    if (key !== this.#currentKey) {
      this.#store.countStale(page.bars.length);
      return;
    }
    const tf = this.#currentTf;
    const updates: BarUpdate[] = page.bars.map((bar) => {
      const endMs = bucketEnd(bar.t, tf) * 1000;
      if (endMs <= page.asOf) {
        return { bar, authority: "final" as const, asOf: page.asOf };
      }
      return {
        bar,
        authority: "snapshot" as const,
        asOf: page.asOf,
        ...(page.cutoff !== undefined ? { cutoff: page.cutoff } : {}),
      };
    });
    this.#store.mergeBars(updates);
    if (page.coverage !== undefined) {
      for (const [id, p] of [...this.pendingRanges]) {
        if (p.key === key && p.from <= page.coverage.to && p.to >= page.coverage.from) {
          this.pendingRanges.delete(id);
        }
      }
    }
  }

  pushTicks(key: SeriesKey, ticks: readonly Tick[]): void {
    if (this.#destroyed || this.#store === null) return;
    if (key !== this.#currentKey) {
      this.#store.countStale(ticks.length);
      return;
    }
    this.#store.applyTicks(ticks);
  }

  pushBars(key: SeriesKey, updates: readonly BarUpdate[]): void {
    if (this.#destroyed || this.#store === null) return;
    if (key !== this.#currentKey) {
      this.#store.countStale(updates.length);
      return;
    }
    this.#store.mergeBars(updates);
  }

  setTransportState(state: FeedState): void {
    if (this.#destroyed) return;
    this.transportHistory.push(state);
  }

  setSourceStatus(status: { readonly simulated?: boolean; readonly marketOpen?: boolean | null }): void {
    if (this.#destroyed) return;
    this.sourceStatusHistory.push(status);
  }

  markPending(key: SeriesKey, from: number, to: number): Unsubscribe {
    if (this.#destroyed) return () => {};
    this.totalMarkPendingCalls++;
    const id = this.#nextPendingId++;
    this.pendingRanges.set(id, { key, from, to });
    let cleared = false;
    return () => {
      if (cleared) return;
      cleared = true;
      this.totalClearPendingCalls++;
      this.pendingRanges.delete(id);
    };
  }

  digest(key: SeriesKey, from: number, to: number): ChartDigest | null {
    if (this.#destroyed || this.#store === null || this.#currentTf === null || key !== this.#currentKey) return null;
    const d = this.#store.digest(from, to);
    const expectedSlots = bucketsBetween(from, to, this.#currentTf) + 1;
    return {
      key,
      from,
      to,
      expectedSlots,
      bars: d.count,
      missingSlots: Math.max(0, expectedSlots - d.count),
      revised: d.revised,
      conflicts: d.conflicts,
      hash: d.hash,
    };
  }

  setOptions(_options: ChartOptions): void {}
  resize(_width?: number, _height?: number): void {}
  goLive(): void {}
  fitAll(): void {}

  on<K extends keyof ChartEvents>(event: K, cb: (payload: ChartEvents[K]) => void): Unsubscribe {
    if (this.#destroyed) return () => {};
    this.#listeners[event].add(cb);
    return () => {
      this.#listeners[event].delete(cb);
    };
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#emit("destroy", { reason: "destroy" });
    this.#destroyed = true;
    for (const set of Object.values(this.#listeners)) {
      set.clear();
    }
    this.pendingRanges.clear();
  }
}

const btc1m = (): SeriesDescriptor => ({
  symbol: "BTC/USD",
  timeframe: "1m",
  priceFormat: { precision: 2, minMove: 0.01 },
  session: "24x7",
  hasVolume: false,
});

const eth1m = (): SeriesDescriptor => ({
  symbol: "ETH/USD",
  timeframe: "1m",
  priceFormat: { precision: 2, minMove: 0.01 },
  session: "24x7",
  hasVolume: true,
});

interface MockSocketConnection {
  readonly handlers: Parameters<FeedSocketFactory>[1];
  closed: boolean;
  readonly sent: ClientMsg[];
}

function createMockRelay(host: ManualHost, opts: { epoch?: string; simulated?: boolean } = {}) {
  let epoch = opts.epoch ?? "ep-1";
  const simulated = opts.simulated ?? false;
  const activeSockets = new Set<MockSocketConnection>();
  const subscriptions = new Set<string>();
  const sentMessages: ClientMsg[] = [];
  const historyRequests: HistoryRequestParams[] = [];

  // Ground truth stores per symbol+tf for deterministic convergence checks.
  const truth = new Map<string, ReferenceSeriesStore>();
  const seqBySym = new Map<string, number>();

  const getTruth = (sym: string, tfStr: string): ReferenceSeriesStore => {
    const k = `${sym}|${tfStr}`;
    let s = truth.get(k);
    if (!s) {
      s = new ReferenceSeriesStore({ timeframe: parseTimeframe(tfStr), retainBuckets: 512 });
      truth.set(k, s);
    }
    return s;
  };

  const openSocket: FeedSocketFactory = (_url, handlers) => {
    const conn: MockSocketConnection = { handlers, closed: false, sent: [] };
    activeSockets.add(conn);

    const openTimer = host.scheduler.setTimer(1, () => {
      if (conn.closed) return;
      handlers.onOpen();
      const hello: ServerMsg = {
        type: "hello",
        v: PROTOCOL_VERSION,
        epoch,
        serverTime: host.clock.now(),
        heartbeatMs: 10_000,
        simulated,
      };
      handlers.onMessage(JSON.stringify(hello));
    });

    return {
      send: (data: string) => {
        if (conn.closed) return;
        const msg = JSON.parse(data) as ClientMsg;
        conn.sent.push(msg);
        sentMessages.push(msg);
        if (msg.type === "subscribe") {
          for (const sym of msg.syms) subscriptions.add(sym);
        } else if (msg.type === "unsubscribe") {
          for (const sym of msg.syms) subscriptions.delete(sym);
        }
      },
      close: () => {
        openTimer();
        conn.closed = true;
        activeSockets.delete(conn);
      },
    };
  };

  const broadcast = (msg: ServerMsg) => {
    const frame = JSON.stringify(msg);
    for (const c of [...activeSockets]) {
      if (!c.closed) c.handlers.onMessage(frame);
    }
  };

  const emitTick = (sym: string, tsMs: number, p: number, size?: number) => {
    const seq = (seqBySym.get(sym) ?? 0) + 1;
    seqBySym.set(sym, seq);
    const tick: Tick = { ts: tsMs, p, seq, ...(size !== undefined ? { size } : {}) };
    getTruth(sym, "1m").applyTicks([tick]);
    if (subscriptions.has(sym)) {
      broadcast({
        type: "tick",
        sym,
        ts: tsMs,
        p,
        seq,
        ...(size !== undefined ? { size } : {}),
      });
    }
  };

  const sealMinute = (sym: string, bucketT: number, overrideClose?: number) => {
    const store = getTruth(sym, "1m");
    const idx = store.indexOf(bucketT);
    const existing = idx >= 0 ? store.at(idx) : undefined;
    const bar: Bar = existing
      ? {
          t: bucketT,
          o: existing.o,
          h: overrideClose !== undefined ? Math.max(existing.h, overrideClose) : existing.h,
          l: overrideClose !== undefined ? Math.min(existing.l, overrideClose) : existing.l,
          c: overrideClose ?? existing.c,
          v: existing.v,
        }
      : {
          t: bucketT,
          o: 100,
          h: Math.max(100, overrideClose ?? 100),
          l: Math.min(100, overrideClose ?? 100),
          c: overrideClose ?? 100,
          v: Number.NaN,
        };
    const asOf = (bucketT + 60) * 1000;
    store.mergeBars([{ bar, authority: "final", asOf }]);
    return bar;
  };

  const requestHistory: HistoryPageRequester = (params, _registerAbort) => {
    historyRequests.push(params);
    const store = getTruth(params.sym, params.tf);
    const tf = parseTimeframe(params.tf);
    const bars: Array<readonly [number, number, number, number, number, number | null]> = [];
    for (let i = 0; i < store.length; i++) {
      const c = store.at(i)!;
      if (c.t >= params.from && c.t <= params.to) {
        bars.push([c.t, c.o, c.h, c.l, c.c, Number.isNaN(c.v) ? null : c.v]);
      }
    }
    const nowMs = host.clock.now();
    const coverageFrom = alignTime(params.from, tf);
    const coverageTo = alignTime(params.to, tf);
    const resp: HistoryResponse = {
      sym: params.sym,
      tf: params.tf,
      asOf: nowMs,
      cutoff: nowMs,
      absentMeans: "unknown",
      coverage: { from: coverageFrom, to: coverageTo },
      bars,
      exhausted: false,
    };
    return Promise.resolve(resp);
  };

  const setEpoch = (nextEpoch: string) => {
    epoch = nextEpoch;
    seqBySym.clear();
  };

  return {
    openSocket,
    requestHistory,
    emitTick,
    sealMinute,
    broadcast,
    getTruth,
    setEpoch,
    sentMessages,
    historyRequests,
    activeSockets,
  };
}

describe("feed driver and chaos transport", () => {
  it("converts HistoryResponse to HistoryPage preserving NaN volumes and optional fields", () => {
    const page = historyResponseToPage({
      sym: "BTC/USD",
      tf: "1m",
      asOf: 100_000,
      cutoff: 99_500,
      absentMeans: "unknown",
      coverage: { from: 60, to: 120 },
      bars: [
        [60, 10, 12, 9, 11, null],
        [120, 11, 13, 10, 12, 4.5],
      ],
      exhausted: true,
    });
    expect(page.asOf).toBe(100_000);
    expect(page.cutoff).toBe(99_500);
    expect(page.coverage).toEqual({ from: 60, to: 120 });
    expect(page.absentMeans).toBe("unknown");
    expect(page.exhausted).toBe(true);
    expect(page.bars).toHaveLength(2);
    expect(Number.isNaN(page.bars[0]!.v)).toBe(true);
    expect(page.bars[1]).toEqual({ t: 120, o: 11, h: 13, l: 10, c: 12, v: 4.5 });

    const minimal = historyResponseToPage({
      sym: "BTC/USD",
      tf: "1m",
      asOf: 200_000,
      absentMeans: "no-trades",
      coverage: { from: 60, to: 60 },
      bars: [],
      exhausted: false,
    });
    expect("cutoff" in minimal).toBe(false);
    expect(minimal.absentMeans).toBe("no-trades");
    expect(minimal.exhausted).toBe(false);
  });

  it("uses NeedDataEvent.series without parsing opaque SeriesKey and unsubscribes on symbol switch", async () => {
    const host = createManualHost(1_797_148_800_000, 1);
    const chart = new TestChart(host);
    const relay = createMockRelay(host, { simulated: true });

    const conn = createFeedDriver(chart, host, {
      streamUrl: "wss://relay.local/v1/stream",
      historyUrl: "https://relay.local/v1/history",
      openSocket: relay.openSocket,
      requestHistory: relay.requestHistory,
    });

    await host.advanceAsync(5);
    expect(conn.state).toBe("live");
    expect(chart.sourceStatusHistory).toContainEqual({ simulated: true });

    const k1 = chart.setSeries(btc1m());
    expect(k1).toBe("opaque-1");
    await flushMicrotasks();

    expect(relay.historyRequests[0]?.sym).toBe("BTC/USD");
    expect(relay.historyRequests[0]?.tf).toBe("1m");
    expect(relay.historyRequests[0]?.limit).toBe(5000);
    expect(relay.sentMessages).toContainEqual({ type: "subscribe", syms: ["BTC/USD"] });

    // Deliver ticks up to seq 5 on BTC/USD
    relay.emitTick("BTC/USD", host.nowMs + 1000, 50_000);
    relay.emitTick("BTC/USD", host.nowMs + 2000, 50_010);

    // Switch symbol to ETH/USD
    const k2 = chart.setSeries(eth1m());
    expect(k2).toBe("opaque-2");
    await flushMicrotasks();

    expect(relay.sentMessages).toContainEqual({ type: "unsubscribe", syms: ["BTC/USD"] });
    expect(relay.sentMessages).toContainEqual({ type: "subscribe", syms: ["ETH/USD"] });
    expect(relay.historyRequests[1]?.sym).toBe("ETH/USD");

    // Switching back to BTC/USD after relay seq advanced should NOT trigger false seqGap
    relay.emitTick("BTC/USD", host.nowMs + 3000, 50_020);
    relay.emitTick("BTC/USD", host.nowMs + 4000, 50_030);
    chart.setSeries(btc1m());
    await flushMicrotasks();
    const stateBefore = conn.state;
    relay.emitTick("BTC/USD", host.nowMs + 5000, 50_040);
    expect(stateBefore).toBe("live");
    expect(conn.state).toBe("live");

    conn.close();
    expect(host.pendingCount).toBe(0);
  });

  it("handles stale 1m -> 5m -> 1m delayed responses by carrying original key and aborting on switch", async () => {
    const host = createManualHost();
    const chart = new TestChart(host);
    const relay = createMockRelay(host);

    interface DeferredReq {
      params: HistoryRequestParams;
      abortCount: number;
      resolve: (resp: HistoryResponse) => void;
      reject: (err: unknown) => void;
    }
    const deferreds: DeferredReq[] = [];
    const requester: HistoryPageRequester = (params, registerAbort) => {
      return new Promise<HistoryResponse>((resolve, reject) => {
        const entry: DeferredReq = { params, abortCount: 0, resolve, reject };
        deferreds.push(entry);
        registerAbort(() => {
          entry.abortCount++;
        });
      });
    };

    const conn = createFeedDriver(chart, host, {
      streamUrl: "wss://relay.local/v1/stream",
      historyUrl: "https://relay.local/v1/history",
      openSocket: relay.openSocket,
      requestHistory: requester,
    });
    await host.advanceAsync(5);

    const k1mA = chart.setSeries(btc1m());
    const k5m = chart.setTimeframe("5m");
    const k1mB = chart.setTimeframe("1m");

    expect(deferreds).toHaveLength(3);
    expect(deferreds[0]!.abortCount).toBe(1);
    expect(deferreds[1]!.abortCount).toBe(1);
    expect(deferreds[2]!.abortCount).toBe(0);
    // Pending cleared on abort for superseded keys, only k1mB remains pending
    expect([...chart.pendingRanges.values()].every((p) => p.key === k1mB)).toBe(true);

    // Resolve current 1m request first
    const t0 = 1_797_148_500;
    deferreds[2]!.resolve({
      sym: "BTC/USD",
      tf: "1m",
      asOf: t0 * 1000 + 60_000,
      absentMeans: "unknown",
      coverage: { from: t0, to: t0 },
      bars: [[t0, 100, 105, 95, 102, null]],
      exhausted: false,
    });
    await flushMicrotasks();
    expect(chart.pendingRanges.size).toBe(0);

    // Now the stale 5m delayed response resolves (even ignoring abort!):
    // It MUST carry the original k5m key so the chart drops it cleanly.
    deferreds[1]!.resolve({
      sym: "BTC/USD",
      tf: "5m",
      asOf: t0 * 1000 + 300_000,
      absentMeans: "unknown",
      coverage: { from: t0, to: t0 },
      bars: [[t0, 999, 999, 999, 999, null]],
      exhausted: false,
    });
    await flushMicrotasks();

    expect(chart.mergeHistoryCalls).toContainEqual({ key: k5m, bars: 1 });
    expect(chart.mergeHistoryCalls).toContainEqual({ key: k1mB, bars: 1 });
    expect(chart.store!.stats.staleDropped).toBe(1);
    expect(chart.store!.first()!.c).toBe(102);
    expect(k1mA).not.toBe(k1mB);

    conn.close();
    expect(host.pendingCount).toBe(0);
  });

  it("clears pending indicators on failed and aborted fetches", async () => {
    const host = createManualHost();
    const chart = new TestChart(host);
    const relay = createMockRelay(host);

    let mode: "fail" | "hang" = "fail";
    let abortedHooks = 0;
    const requester: HistoryPageRequester = (_params, registerAbort) => {
      if (mode === "fail") {
        return Promise.reject(new Error("HTTP 500"));
      }
      return new Promise<HistoryResponse>((_resolve, reject) => {
        registerAbort(() => {
          abortedHooks++;
          reject(new Error("aborted"));
        });
      });
    };

    const conn = createFeedDriver(chart, host, {
      streamUrl: "wss://relay.local/v1/stream",
      historyUrl: "https://relay.local/v1/history",
      openSocket: relay.openSocket,
      requestHistory: requester,
    });
    await host.advanceAsync(5);

    chart.setSeries(btc1m());
    await flushMicrotasks();
    expect(chart.totalMarkPendingCalls).toBe(1);
    expect(chart.totalClearPendingCalls).toBe(1);
    expect(chart.pendingRanges.size).toBe(0);

    // Now test abort on close mid-fetch
    mode = "hang";
    chart.emitNeedData("scroll-back", 1_797_148_200, 1_797_148_500);
    expect(chart.pendingRanges.size).toBe(1);

    conn.close();
    await flushMicrotasks();
    expect(abortedHooks).toBe(1);
    expect(chart.pendingRanges.size).toBe(0);
    expect(chart.totalMarkPendingCalls).toBe(2);
    expect(chart.totalClearPendingCalls).toBe(2);
    expect(host.pendingCount).toBe(0);
  });

  it("drives silence watchdog (live -> stale -> reconnecting) and post-close candle reconciliation", async () => {
    const startMs = 1_797_148_800_000;
    const host = createManualHost(startMs, 7);
    const chart = new TestChart(host);
    const relay = createMockRelay(host);

    const timings: FeedTimings = {
      staleMs: 10_000,
      deadMs: 25_000,
      backoffBaseMs: 500,
      backoffMaxMs: 5_000,
    };

    const conn = createFeedDriver(chart, host, {
      streamUrl: "wss://relay.local/v1/stream",
      historyUrl: "https://relay.local/v1/history",
      openSocket: relay.openSocket,
      requestHistory: relay.requestHistory,
      timings,
    });
    await host.advanceAsync(5);
    const key = chart.setSeries(btc1m());
    await flushMicrotasks();

    // Tick at t=1s inside bucket T0 = 1_797_148_800
    relay.emitTick("BTC/USD", startMs + 1_000, 100);
    expect(chart.store!.last()!.c).toBe(100);

    // Silence past staleMs (10s) -> transitions to stale
    await host.advanceAsync(10_500);
    expect(conn.state).toBe("stale");

    // Heartbeat recovers stale -> live
    relay.broadcast({ type: "hb", serverTime: host.nowMs });
    expect(conn.state).toBe("live");

    // Silence past deadMs (25s) -> drops socket -> reconnecting -> reconnects
    await host.advanceAsync(26_000);
    expect(chart.transportHistory).toContain("reconnecting");
    await host.advanceAsync(1_000);
    expect(conn.state).toBe("live");

    // Now test post-close candle reconciliation at bucketEnd + 3000ms (63s from startMs)
    // Seal minute 0 with a slightly revised final close (104 vs live tick 100)
    const bucketT0 = startMs / 1000;
    relay.sealMinute("BTC/USD", bucketT0, 104);
    // Re-emit a tick in bucketT0 or advance to bucketEnd + 3s after a tick in bucketT0
    const remainingToReconcile = bucketT0 * 1000 + 63_000 - host.nowMs;
    relay.emitTick("BTC/USD", host.nowMs + 500, 100);
    await host.advanceAsync(remainingToReconcile + 100);

    const reconciledCell = chart.store!.at(chart.store!.indexOf(bucketT0));
    expect(reconciledCell).toBeDefined();
    expect(reconciledCell!.c).toBe(104);
    expect((reconciledCell!.flags & BarFlag.FINAL) !== 0).toBe(true);
    expect((reconciledCell!.flags & BarFlag.REVISED) !== 0).toBe(true);

    conn.close();
    expect(host.pendingCount).toBe(0);
    expect(key).toBe("opaque-1");
  });

  it("handles status, bar, resync, and ignores malformed WS frames", async () => {
    const startMs = 1_797_148_800_000;
    const host = createManualHost(startMs, 11);
    const chart = new TestChart(host);
    const relay = createMockRelay(host);

    const conn = createFeedDriver(chart, host, {
      streamUrl: "wss://relay.local/v1/stream",
      historyUrl: "https://relay.local/v1/history",
      openSocket: relay.openSocket,
      requestHistory: relay.requestHistory,
    });
    await host.advanceAsync(5);
    chart.setSeries(btc1m());
    await flushMicrotasks();

    // Malformed frames must not throw or break state
    for (const sock of relay.activeSockets) {
      sock.handlers.onMessage("{broken json");
      sock.handlers.onMessage('{"type":"unknown_msg"}');
    }
    expect(conn.state).toBe("live");

    // Status for active sym and global
    relay.broadcast({ type: "status", sym: "BTC/USD", state: "market_closed" });
    relay.broadcast({ type: "status", sym: "OTHER", state: "market_closed" });
    relay.broadcast({ type: "status", state: "live" });
    expect(chart.sourceStatusHistory).toEqual([{ simulated: false }, { marketOpen: false }, { marketOpen: true }]);

    // Bar push for matching (sym, tf) vs non-matching tf
    const t0 = startMs / 1000;
    relay.broadcast({
      type: "bar",
      sym: "BTC/USD",
      tf: "1m",
      t: t0,
      o: 200,
      h: 210,
      l: 195,
      c: 205,
      v: Number.NaN,
      authority: "final",
      asOf: startMs + 60_000,
    });
    relay.broadcast({
      type: "bar",
      sym: "BTC/USD",
      tf: "5m",
      t: t0,
      o: 999,
      h: 999,
      l: 999,
      c: 999,
      v: Number.NaN,
      authority: "final",
      asOf: startMs + 60_000,
    });
    expect(chart.store!.at(chart.store!.indexOf(t0))?.c).toBe(205);

    // Resync message fetches [fromTime, ceil(now / 1000)]
    relay.sealMinute("BTC/USD", t0 - 60, 198);
    relay.broadcast({ type: "resync", sym: "BTC/USD", fromTime: t0 - 60 });
    await flushMicrotasks();
    expect(chart.store!.at(chart.store!.indexOf(t0 - 60))?.c).toBe(198);

    conn.close();
    expect(host.pendingCount).toBe(0);
  });

  it("recovers from a 2-minute partition and converges to the relay's final bars", async () => {
    const startSec = 1_797_148_800;
    const host = createManualHost(startSec * 1000, 99);
    const chart = new TestChart(host);
    const relay = createMockRelay(host);

    const chaos = createChaosSocketFactory(relay.openSocket, host.scheduler, host.random, {
      enabled: false,
      duplicateProb: 0,
      reorderWindowMs: 0,
      dropProb: 0,
    });

    const conn = createFeedDriver(chart, host, {
      streamUrl: "wss://relay.local/v1/stream",
      historyUrl: "https://relay.local/v1/history",
      openSocket: chaos.openSocket,
      requestHistory: relay.requestHistory,
      timings: DEFAULT_FEED_TIMINGS,
    });

    await host.advanceAsync(5);
    const key = chart.setSeries(btc1m());
    await flushMicrotasks();

    // Stream 1 Hz ticks across 5 minutes (300 seconds), sealing each minute as it closes.
    // Inject a 2-minute (120_000 ms) partition mid-minute at s = 110..230.
    for (let s = 0; s < 300; s++) {
      if (s === 110) {
        chaos.controller.triggerPartition(120_000);
      }
      const tickMs = startSec * 1000 + s * 1000;
      const advanceBy = tickMs - host.nowMs;
      if (advanceBy > 0) {
        await host.advanceAsync(advanceBy);
      }
      const price = 48_000 + ((s * 17) % 97) - 40;
      relay.emitTick("BTC/USD", tickMs, price);

      if (s % 60 === 59) {
        const minuteOpen = startSec + Math.floor(s / 60) * 60;
        relay.sealMinute("BTC/USD", minuteOpen);
      }
    }

    // Advance past post-close reconciliation for minute 4 (startSec + 240..300)
    await host.advanceAsync(5_000);
    expect(conn.state).toBe("live");

    const truth = relay.getTruth("BTC/USD", "1m");
    const fromT = startSec;
    const toT = startSec + 240;
    const digest = chart.digest(key, fromT, toT)!;
    expect(digest.missingSlots).toBe(0);
    expect(digest.bars).toBe(5);

    for (let m = 0; m < 5; m++) {
      const t = startSec + m * 60;
      const actual = chart.store!.at(chart.store!.indexOf(t))!;
      const expected = truth.at(truth.indexOf(t))!;
      expect(actual.t).toBe(expected.t);
      expect(actual.o).toBe(expected.o);
      expect(actual.h).toBe(expected.h);
      expect(actual.l).toBe(expected.l);
      expect(actual.c).toBe(expected.c);
      expect(Number.isNaN(actual.v)).toBe(true);
      expect((actual.flags & BarFlag.FINAL) !== 0).toBe(true);
    }

    expect(chaos.controller.getMetrics().partitions).toBe(1);
    conn.close();
    chaos.controller.closeAll();
    expect(host.pendingCount).toBe(0);
  });

  it("converges under 30% duplicates, 2s reorder, 5% drop, bursts, and relay epoch restarts", async () => {
    const startSec = 1_797_148_800;
    const host = createManualHost(startSec * 1000, 12345);
    const chart = new TestChart(host);
    const relay = createMockRelay(host, { epoch: "ep-1" });

    const chaos = createChaosSocketFactory(relay.openSocket, host.scheduler, host.random, {
      enabled: true,
      duplicateProb: 0.3,
      reorderWindowMs: 2_000,
      dropProb: 0.05,
    });

    const conn = createFeedDriver(chart, host, {
      streamUrl: "wss://relay.local/v1/stream",
      historyUrl: "https://relay.local/v1/history",
      openSocket: chaos.openSocket,
      requestHistory: relay.requestHistory,
    });

    await host.advanceAsync(5);
    const key = chart.setSeries(btc1m());
    await flushMicrotasks();

    // Deliver 240 1-Hz ticks across 4 minutes with chaos active and an epoch restart at s=120
    for (let s = 0; s < 240; s++) {
      if (s === 120) {
        relay.setEpoch("ep-2");
        chaos.controller.injectEpochRestart();
      }
      const tickMs = startSec * 1000 + s * 1000;
      const advanceBy = tickMs - host.nowMs;
      if (advanceBy > 0) {
        await host.advanceAsync(advanceBy);
      }
      const price = 50_000 + Math.round(Math.sin(s / 10) * 120);
      relay.emitTick("BTC/USD", tickMs, price);

      if (s % 60 === 59) {
        const minuteOpen = startSec + Math.floor(s / 60) * 60;
        relay.sealMinute("BTC/USD", minuteOpen);
      }
    }

    // Also exercise burstDelayMs briefly
    chaos.controller.setConfig({ burstDelayMs: 200 });
    expect(chaos.controller.getConfig().burstDelayMs).toBe(200);
    relay.emitTick("BTC/USD", startSec * 1000 + 240_000, 50_100);
    relay.emitTick("BTC/USD", startSec * 1000 + 241_000, 50_110);

    // Let reorder + burst + post-close reconciliation timers finish
    await host.advanceAsync(10_000);

    const metrics = chaos.controller.getMetrics();
    expect(metrics.passed).toBeGreaterThan(200);
    expect(metrics.duplicated).toBeGreaterThan(30);
    expect(metrics.reordered).toBeGreaterThan(50);
    expect(metrics.dropped).toBeGreaterThan(0);
    expect(metrics.epochRestarts).toBe(1);

    const truth = relay.getTruth("BTC/USD", "1m");
    const digest = chart.digest(key, startSec, startSec + 180)!;
    expect(digest.missingSlots).toBe(0);
    expect(digest.bars).toBe(4);

    for (let m = 0; m < 4; m++) {
      const t = startSec + m * 60;
      const actual = chart.store!.at(chart.store!.indexOf(t))!;
      const expected = truth.at(truth.indexOf(t))!;
      expect(actual.o).toBe(expected.o);
      expect(actual.h).toBe(expected.h);
      expect(actual.l).toBe(expected.l);
      expect(actual.c).toBe(expected.c);
      expect((actual.flags & BarFlag.FINAL) !== 0).toBe(true);
    }

    conn.close();
    chaos.controller.closeAll();
    expect(host.pendingCount).toBe(0);
  });

  it("enforces one-way teardown: chart.destroy closes socket/fetches/timers; conn.close leaves chart intact", async () => {
    // 1) conn.close() mid-fetch + mid-backoff leaves chart intact and is idempotent
    {
      const host = createManualHost();
      const chart = new TestChart(host);
      const relay = createMockRelay(host);

      let socketClosedCount = 0;
      const trackedOpenSocket: FeedSocketFactory = (url, handlers) => {
        const h = relay.openSocket(url, handlers);
        return {
          send: (d) => h.send(d),
          close: () => {
            socketClosedCount++;
            h.close();
          },
        };
      };

      let fetchAborted = 0;
      const hangingHistory: HistoryPageRequester = (_params, registerAbort) =>
        new Promise((_resolve, reject) => {
          registerAbort(() => {
            fetchAborted++;
            reject(new Error("aborted"));
          });
        });

      const conn = createFeedDriver(chart, host, {
        streamUrl: "wss://relay.local/v1/stream",
        historyUrl: "https://relay.local/v1/history",
        openSocket: trackedOpenSocket,
        requestHistory: hangingHistory,
      });

      await host.advanceAsync(5);
      chart.setSeries(btc1m());
      expect(chart.pendingRanges.size).toBe(1);

      conn.close();
      conn.close(); // idempotent
      await flushMicrotasks();

      expect(conn.state).toBe("closed");
      expect(socketClosedCount).toBe(1);
      expect(fetchAborted).toBe(1);
      expect(chart.pendingRanges.size).toBe(0);
      expect(host.pendingCount).toBe(0);
      expect(chart.destroyed).toBe(false);
      expect(chart.transportHistory[chart.transportHistory.length - 1]).toBe("closed");
    }

    // 2) chart.destroy() mid-fetch with open socket closes socket, aborts fetch, and returns scheduler.pending to 0
    {
      const host = createManualHost();
      const chart = new TestChart(host);
      const relay = createMockRelay(host);

      let socketClosedCount = 0;
      const trackedOpenSocket: FeedSocketFactory = (url, handlers) => {
        const h = relay.openSocket(url, handlers);
        return {
          send: (d) => h.send(d),
          close: () => {
            socketClosedCount++;
            h.close();
          },
        };
      };

      let fetchAborted = 0;
      const hangingHistory: HistoryPageRequester = (_params, registerAbort) =>
        new Promise((_resolve, reject) => {
          registerAbort(() => {
            fetchAborted++;
            reject(new Error("aborted"));
          });
        });

      const conn = createFeedDriver(chart, host, {
        streamUrl: "wss://relay.local/v1/stream",
        historyUrl: "https://relay.local/v1/history",
        openSocket: trackedOpenSocket,
        requestHistory: hangingHistory,
      });

      await host.advanceAsync(5);
      chart.setSeries(btc1m());
      relay.emitTick("BTC/USD", host.nowMs + 1000, 50_000);
      expect(host.pendingCount).toBeGreaterThan(0);

      chart.destroy();
      await flushMicrotasks();

      expect(chart.destroyed).toBe(true);
      expect(conn.state).toBe("closed");
      expect(socketClosedCount).toBe(1);
      expect(fetchAborted).toBe(1);
      expect(host.pendingCount).toBe(0);
    }

    // 3) chart.destroy() mid-backoff + mid-fetch cancels retry timer, aborts fetch, and leaves pending=0
    {
      const host = createManualHost();
      const chart = new TestChart(host);
      const relay = createMockRelay(host);

      let fetchAborted = 0;
      const hangingHistory: HistoryPageRequester = (_params, registerAbort) =>
        new Promise((_resolve, reject) => {
          registerAbort(() => {
            fetchAborted++;
            reject(new Error("aborted"));
          });
        });

      const conn = createFeedDriver(chart, host, {
        streamUrl: "wss://relay.local/v1/stream",
        historyUrl: "https://relay.local/v1/history",
        openSocket: relay.openSocket,
        requestHistory: hangingHistory,
      });

      await host.advanceAsync(5);
      chart.setSeries(btc1m());
      for (const sock of [...relay.activeSockets]) {
        sock.handlers.onClose(1006);
      }
      expect(conn.state).toBe("reconnecting");
      expect(host.pendingCount).toBeGreaterThan(0);

      chart.destroy();
      await flushMicrotasks();

      expect(chart.destroyed).toBe(true);
      expect(conn.state).toBe("closed");
      expect(fetchAborted).toBe(1);
      expect(host.pendingCount).toBe(0);
    }
  });

  it("handles synchronous openSocket handshake and resync backfill retries", async () => {
    const startMs = 1_797_148_800_000;
    const host = createManualHost(startMs, 55);
    const chart = new TestChart(host);
    const sent: ClientMsg[] = [];
    let activeHandlers: Parameters<FeedSocketFactory>[1] | null = null;

    const syncOpenSocket: FeedSocketFactory = (_url, handlers) => {
      activeHandlers = handlers;
      handlers.onOpen();
      handlers.onMessage(
        JSON.stringify({
          type: "hello",
          v: PROTOCOL_VERSION,
          epoch: "sync-ep",
          serverTime: host.clock.now(),
          heartbeatMs: 10_000,
          simulated: false,
        }),
      );
      return {
        send: (d) => {
          sent.push(JSON.parse(d) as ClientMsg);
        },
        close: () => {
          activeHandlers = null;
        },
      };
    };

    let attempt = 0;
    const t0 = startMs / 1000;
    const flakyRequester: HistoryPageRequester = (params) => {
      attempt++;
      // Fail the first backfill request (attempt 2 after initial needData), then succeed on retry
      if (attempt === 2) {
        return Promise.reject(new Error("transient 503"));
      }
      return Promise.resolve({
        sym: params.sym,
        tf: params.tf,
        asOf: host.clock.now(),
        absentMeans: "unknown",
        coverage: { from: t0, to: t0 },
        bars: [[t0, 100, 102, 99, 101, null]],
        exhausted: false,
      });
    };

    const conn = createFeedDriver(chart, host, {
      streamUrl: "wss://relay.local/v1/stream",
      historyUrl: "https://relay.local/v1/history",
      openSocket: syncOpenSocket,
      requestHistory: flakyRequester,
    });

    expect(conn.state).toBe("live");
    chart.setSeries(btc1m());
    await flushMicrotasks();
    expect(sent).toContainEqual({ type: "subscribe", syms: ["BTC/USD"] });

    // Deliver seq 1, then seq 3 (gap!) -> triggers resyncing backfill which fails once then retries via timer
    activeHandlers!.onMessage(JSON.stringify({ type: "tick", sym: "BTC/USD", ts: startMs + 1000, p: 100, seq: 1 }));
    activeHandlers!.onMessage(JSON.stringify({ type: "tick", sym: "BTC/USD", ts: startMs + 2000, p: 101, seq: 3 }));
    await flushMicrotasks();
    expect(conn.state).toBe("resyncing");

    // Advance past retry backoff -> retryTimer fires -> backfill succeeds -> returns to live
    await host.advanceAsync(1_000);
    expect(conn.state).toBe("live");
    expect(chart.store!.at(chart.store!.indexOf(t0))?.c).toBe(101);

    conn.close();
    expect(host.pendingCount).toBe(0);
  });
});

