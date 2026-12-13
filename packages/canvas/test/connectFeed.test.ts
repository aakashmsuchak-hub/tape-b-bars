import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  alignTime,
  type Bar,
  BarFlag,
  type BarUpdate,
  bucketEnd,
  bucketsBetween,
  type ChartApi,
  type ChartDigest,
  type ChartEvents,
  type ChartOptions,
  type ClientMsg,
  type FeedState,
  type HistoryPage,
  type HistoryResponse,
  type NeedDataEvent,
  parseTimeframe,
  PROTOCOL_VERSION,
  ReferenceSeriesStore,
  type SeriesDescriptor,
  type SeriesKey,
  type ServerMsg,
  stepTime,
  type Tick,
  type Timeframe,
  type Unsubscribe,
} from "@tape-b-bars/core";
import { connectChaosFeed, connectFeed, createCountingScheduler } from "../src/connectFeed.js";
import {
  buildHistoryUrl,
  createBrowserHistoryRequester,
  createBrowserSocketFactory,
} from "../src/wsTransport.js";

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  static instances: MockWebSocket[] = [];
  static throwOnClose = false;

  readonly url: string;
  readyState: number = MockWebSocket.CONNECTING;
  readonly sent: string[] = [];
  closeCalls = 0;

  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== MockWebSocket.OPEN) {
      throw new Error(`InvalidStateError: readyState is ${this.readyState}`);
    }
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls++;
    if (MockWebSocket.throwOnClose) {
      throw new Error("Simulated close failure");
    }
    if (this.readyState === MockWebSocket.CLOSING || this.readyState === MockWebSocket.CLOSED) {
      return;
    }
    this.readyState = MockWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({ type: "open" } as Event);
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  emitServerMsg(msg: ServerMsg): void {
    this.emitMessage(JSON.stringify(msg));
  }

  emitError(event: unknown = { type: "error", message: "socket failure" }): void {
    this.onerror?.(event as Event);
  }

  emitClose(code = 1006): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }

  sentClientMsgs(): ClientMsg[] {
    return this.sent.map((raw) => JSON.parse(raw) as ClientMsg);
  }
}

class MockChart implements ChartApi {
  readonly #nowMs: () => number;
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

  readonly transportStates: FeedState[] = [];
  readonly sourceStatuses: Array<{ readonly simulated?: boolean; readonly marketOpen?: boolean | null }> = [];
  readonly mergeHistoryCalls: Array<{ readonly key: SeriesKey; readonly bars: number }> = [];
  markPendingCalls = 0;
  clearPendingCalls = 0;

  constructor(nowMs: () => number = () => Date.now()) {
    this.#nowMs = nowMs;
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

  listenerCount<K extends keyof ChartEvents>(event: K): number {
    return this.#listeners[event].size;
  }

  #emit<K extends keyof ChartEvents>(event: K, payload: ChartEvents[K]): void {
    for (const cb of [...this.#listeners[event]]) {
      cb(payload);
    }
  }

  setSeries(series: SeriesDescriptor): SeriesKey {
    if (this.#destroyed) return "dead" as SeriesKey;
    const tf = parseTimeframe(series.timeframe);
    // Intentionally opaque key that never exposes symbol or timeframe.
    const key = `opaque-key-${this.#nextKey++}` as SeriesKey;
    this.#currentKey = key;
    this.#currentSeries = series;
    this.#currentTf = tf;
    this.#store = new ReferenceSeriesStore({ timeframe: tf, retainBuckets: 64 });
    this.pendingRanges.clear();

    const nowSec = Math.floor(this.#nowMs() / 1000);
    const to = alignTime(nowSec, tf);
    const from = stepTime(to, tf, -5);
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
    this.transportStates.push(state);
  }

  setSourceStatus(status: { readonly simulated?: boolean; readonly marketOpen?: boolean | null }): void {
    if (this.#destroyed) return;
    this.sourceStatuses.push(status);
  }

  markPending(key: SeriesKey, from: number, to: number): Unsubscribe {
    if (this.#destroyed) return () => {};
    this.markPendingCalls++;
    const id = this.#nextPendingId++;
    this.pendingRanges.set(id, { key, from, to });
    let cleared = false;
    return () => {
      if (cleared) return;
      cleared = true;
      this.clearPendingCalls++;
      this.pendingRanges.delete(id);
    };
  }

  digest(key: SeriesKey, from: number, to: number): ChartDigest | null {
    if (this.#destroyed || this.#store === null || this.#currentTf === null || key !== this.#currentKey) {
      return null;
    }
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
    for (const listeners of Object.values(this.#listeners)) {
      listeners.clear();
    }
    this.pendingRanges.clear();
  }
}

const btcSeries = (timeframe = "1m"): SeriesDescriptor => ({
  symbol: "BTC/USD",
  timeframe,
  priceFormat: { precision: 2, minMove: 0.01 },
  session: "24x7",
  hasVolume: false,
});

const ethSeries = (timeframe = "1m"): SeriesDescriptor => ({
  symbol: "ETH/USD",
  timeframe,
  priceFormat: { precision: 2, minMove: 0.01 },
  session: "24x7",
  hasVolume: true,
});

function makeJsonResponse(body: unknown, status = 200, statusText = "OK"): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => body,
  } as unknown as Response;
}

describe("WS6 browser feed connector", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_797_148_800_000);
    MockWebSocket.instances = [];
    MockWebSocket.throwOnClose = false;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
  });

  describe("wsTransport", () => {
    it("wires WebSocket events, filters non-string frames, extracts errors, and closes safely", () => {
      const openSocket = createBrowserSocketFactory(MockWebSocket as unknown as typeof WebSocket);
      const events: string[] = [];
      const errors: string[] = [];
      const closes: number[] = [];

      const handle = openSocket("wss://relay.test/v1/stream", {
        onOpen: () => events.push("open"),
        onMessage: (frame) => events.push(`msg:${frame}`),
        onClose: (code) => closes.push(code),
        onError: (msg) => errors.push(msg),
      });

      const ws = MockWebSocket.instances[0]!;
      expect(ws.url).toBe("wss://relay.test/v1/stream");

      ws.emitOpen();
      ws.emitMessage('{"type":"hb","serverTime":1}');
      ws.emitMessage(new Uint8Array([1, 2, 3])); // binary frame ignored
      ws.emitError({ message: "transient error" });
      ws.emitError({ type: "error" });

      handle.send('{"type":"subscribe","syms":["BTC/USD"]}');
      expect(ws.sent).toEqual(['{"type":"subscribe","syms":["BTC/USD"]}']);

      // Closing when already CLOSING/CLOSED does not throw and close() is idempotent
      ws.readyState = MockWebSocket.CLOSING;
      expect(() => handle.close()).not.toThrow();
      expect(() => handle.close()).not.toThrow();
      expect(ws.closeCalls).toBe(0);

      // Late events after close() are ignored
      ws.emitMessage('{"type":"hb","serverTime":2}');
      ws.emitClose(1000);
      expect(events).toEqual(["open", 'msg:{"type":"hb","serverTime":1}']);
      expect(errors).toEqual(["transient error", "WebSocket error"]);
      expect(closes).toEqual([]);

      // Even if ws.close() throws, handle.close() must not throw
      const handle2 = openSocket("wss://relay.test/v1/stream", {
        onOpen: () => {},
        onMessage: () => {},
        onClose: (code) => closes.push(code),
        onError: () => {},
      });
      const ws2 = MockWebSocket.instances[1]!;
      ws2.emitOpen();
      MockWebSocket.throwOnClose = true;
      expect(() => handle2.close()).not.toThrow();
    });

    it("forwards WebSocket close code when remote closes", () => {
      const openSocket = createBrowserSocketFactory(MockWebSocket as unknown as typeof WebSocket);
      const closes: number[] = [];
      openSocket("wss://relay.test/v1/stream", {
        onOpen: () => {},
        onMessage: () => {},
        onClose: (code) => closes.push(code),
        onError: () => {},
      });
      MockWebSocket.instances[0]!.emitClose(4001);
      expect(closes).toEqual([4001]);
    });

    it("builds history URLs for relative paths and full http/https URLs", () => {
      const params = { sym: "BTC/USD", tf: "1m", from: 1797148500, to: 1797148800, limit: 5000 };
      expect(buildHistoryUrl("/v1/history", params)).toBe(
        "/v1/history?sym=BTC%2FUSD&tf=1m&from=1797148500&to=1797148800&limit=5000",
      );
      expect(buildHistoryUrl("/v1/history?v=1", params)).toBe(
        "/v1/history?v=1&sym=BTC%2FUSD&tf=1m&from=1797148500&to=1797148800&limit=5000",
      );
      expect(buildHistoryUrl("https://relay.example.com/v1/history", params)).toBe(
        "https://relay.example.com/v1/history?sym=BTC%2FUSD&tf=1m&from=1797148500&to=1797148800&limit=5000",
      );
      expect(buildHistoryUrl("http://127.0.0.1:8080/v1/history?token=abc", params)).toBe(
        "http://127.0.0.1:8080/v1/history?token=abc&sym=BTC%2FUSD&tf=1m&from=1797148500&to=1797148800&limit=5000",
      );
    });

    it("validates HTTP status and minimal JSON shape and wires AbortController", async () => {
      const fetchCalls: Array<{ url: string; signal: AbortSignal | undefined }> = [];
      let mode: "ok" | "http500" | "badShape" = "ok";

      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls.push({ url: String(input), signal: init?.signal ?? undefined });
        if (mode === "http500") {
          return makeJsonResponse({ error: "boom" }, 500, "Internal Server Error");
        }
        if (mode === "badShape") {
          return makeJsonResponse({ sym: "BTC/USD", bars: "not-an-array" }, 200);
        }
        const body: HistoryResponse = {
          sym: "BTC/USD",
          tf: "1m",
          asOf: 1_797_148_800_000,
          absentMeans: "unknown",
          coverage: { from: 1797148500, to: 1797148800 },
          bars: [[1797148740, 100, 105, 99, 104, null]],
          exhausted: false,
        };
        return makeJsonResponse(body, 200);
      });

      const requester = createBrowserHistoryRequester("/v1/history", mockFetch as unknown as typeof fetch);
      let abortHook: (() => void) | null = null;
      const res = await requester(
        { sym: "BTC/USD", tf: "1m", from: 1797148500, to: 1797148800, limit: 5000 },
        (fn) => {
          abortHook = fn;
        },
      );
      expect(res.bars).toHaveLength(1);
      expect(fetchCalls[0]?.url).toBe(
        "/v1/history?sym=BTC%2FUSD&tf=1m&from=1797148500&to=1797148800&limit=5000",
      );
      expect(fetchCalls[0]?.signal?.aborted).toBe(false);
      abortHook!();
      expect(fetchCalls[0]?.signal?.aborted).toBe(true);

      mode = "http500";
      await expect(
        requester({ sym: "BTC/USD", tf: "1m", from: 0, to: 60, limit: 10 }, () => {}),
      ).rejects.toThrow(/HTTP 500/);

      mode = "badShape";
      await expect(
        requester({ sym: "BTC/USD", tf: "1m", from: 0, to: 60, limit: 10 }, () => {}),
      ).rejects.toThrow(/bars/i);
    });
  });

  describe("createCountingScheduler", () => {
    it("tracks pending handles across setTimer and requestFrame with Node fallback and rAF", async () => {
      // Node fallback when requestAnimationFrame is unavailable
      (globalThis as Record<string, unknown>).requestAnimationFrame = undefined;
      (globalThis as Record<string, unknown>).cancelAnimationFrame = undefined;

      const scheduler = createCountingScheduler();
      expect(scheduler.pending).toBe(0);

      let frameFired = 0;
      let timer2Fired = 0;
      const cancelFrame = scheduler.requestFrame(() => {
        expect(scheduler.pending).toBe(1); // timer2 still pending, current frame already decremented
        frameFired++;
      });
      const cancelTimer1 = scheduler.setTimer(50, () => {});
      const cancelTimer2 = scheduler.setTimer(50, () => {
        expect(scheduler.pending).toBe(0);
        timer2Fired++;
      });
      expect(scheduler.pending).toBe(3);

      cancelTimer1();
      cancelTimer1(); // idempotent
      expect(scheduler.pending).toBe(2);

      await vi.advanceTimersByTimeAsync(20);
      expect(frameFired).toBe(1);
      expect(scheduler.pending).toBe(1);
      cancelFrame(); // safe after fire
      expect(scheduler.pending).toBe(1);

      await vi.advanceTimersByTimeAsync(35);
      expect(timer2Fired).toBe(1);
      expect(scheduler.pending).toBe(0);
      cancelTimer2(); // safe after fire
      expect(scheduler.pending).toBe(0);

      // Browser rAF path
      const rafCallbacks = new Map<number, FrameRequestCallback>();
      let nextRaf = 1;
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        const id = nextRaf++;
        rafCallbacks.set(id, cb);
        return id;
      }) as typeof requestAnimationFrame;
      globalThis.cancelAnimationFrame = ((id: number) => {
        rafCallbacks.delete(id);
      }) as typeof cancelAnimationFrame;

      let rafFired = 0;
      const c1 = scheduler.requestFrame((t) => {
        rafFired += t;
      });
      const c2 = scheduler.requestFrame(() => {
        rafFired += 999;
      });
      expect(scheduler.pending).toBe(2);
      c2();
      expect(scheduler.pending).toBe(1);
      expect(rafCallbacks.size).toBe(1);

      const remaining = [...rafCallbacks.values()][0]!;
      remaining(123);
      expect(rafFired).toBe(123);
      expect(scheduler.pending).toBe(0);
      c1();
      expect(scheduler.pending).toBe(0);
    });
  });

  describe("connectFeed", () => {
    it("registers listeners before setSeries, fetches /v1/history using ev.series without parsing opaque keys, and streams live ticks", async () => {
      const requestedUrls: string[] = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        const parsed = new URL(url, "http://localhost");
        const sym = parsed.searchParams.get("sym") ?? "";
        const tf = parsed.searchParams.get("tf") ?? "";
        const from = Number(parsed.searchParams.get("from"));
        const to = Number(parsed.searchParams.get("to"));
        const resp: HistoryResponse = {
          sym,
          tf,
          asOf: Date.now(),
          absentMeans: "unknown",
          coverage: { from, to },
          bars: [[to - 60, 48000, 48100, 47950, 48050, null]],
          exhausted: false,
        };
        return makeJsonResponse(resp);
      }) as unknown as typeof fetch;

      const chart = new MockChart();
      const conn = connectFeed(chart, {
        streamUrl: "wss://relay.test/v1/stream",
        historyUrl: "/v1/history",
      });

      // Listeners registered immediately upon connectFeed before setSeries
      expect(chart.listenerCount("needData")).toBe(1);
      expect(chart.listenerCount("destroy")).toBe(1);
      expect(conn.state).toBe("connecting");

      // setSeries triggers needData before hello arrives
      const key1 = chart.setSeries(btcSeries("1m"));
      expect(key1).toBe("opaque-key-1");
      await flushMicrotasks();

      expect(requestedUrls).toHaveLength(1);
      expect(requestedUrls[0]).toMatch(/^\/v1\/history\?sym=BTC%2FUSD&tf=1m&from=\d+&to=\d+&limit=5000$/);
      expect(chart.pendingRanges.size).toBe(0);
      expect(chart.store!.length).toBe(1);
      expect(chart.store!.last()!.c).toBe(48050);

      // Socket opens and sends hello -> subscribes to BTC/USD and enters live
      const ws = MockWebSocket.instances[0]!;
      ws.emitOpen();
      ws.emitServerMsg({
        type: "hello",
        v: PROTOCOL_VERSION,
        epoch: "ep-1",
        serverTime: Date.now(),
        heartbeatMs: 10_000,
        simulated: true,
      });
      await flushMicrotasks();

      expect(conn.state).toBe("live");
      expect(chart.sourceStatuses).toContainEqual({ simulated: true });
      expect(ws.sentClientMsgs()).toContainEqual({ type: "subscribe", syms: ["BTC/USD"] });

      // Live tick updates forming bucket
      const liveTs = Date.now() + 1_000;
      ws.emitServerMsg({ type: "tick", sym: "BTC/USD", ts: liveTs, p: 48200, seq: 1 });
      expect(chart.store!.last()!.c).toBe(48200);

      // Switching symbol unsubscribes old symbol and subscribes new symbol
      chart.setSeries(ethSeries("1m"));
      await flushMicrotasks();
      expect(ws.sentClientMsgs()).toContainEqual({ type: "unsubscribe", syms: ["BTC/USD"] });
      expect(ws.sentClientMsgs()).toContainEqual({ type: "subscribe", syms: ["ETH/USD"] });
      expect(requestedUrls[1]).toMatch(/^\/v1\/history\?sym=ETH%2FUSD&tf=1m/);

      conn.close();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("clears markPending on HTTP 500 error and AbortError with zero stuck pending indicators", async () => {
      let mode: "http500" | "abort" = "http500";
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (mode === "http500") {
          return makeJsonResponse({ error: "server_error" }, 500, "Internal Server Error");
        }
        return new Promise<Response>((_resolve, reject) => {
          const rejectAbort = () => {
            const err = new Error("The operation was aborted.");
            err.name = "AbortError";
            reject(err);
          };
          if (init?.signal?.aborted) {
            rejectAbort();
            return;
          }
          init?.signal?.addEventListener("abort", rejectAbort, { once: true });
        });
      }) as unknown as typeof fetch;

      const chart = new MockChart();
      const conn = connectFeed(chart, {
        streamUrl: "wss://relay.test/v1/stream",
        historyUrl: "/v1/history",
      });

      const ws = MockWebSocket.instances[0]!;
      ws.emitOpen();
      ws.emitServerMsg({
        type: "hello",
        v: PROTOCOL_VERSION,
        epoch: "ep-1",
        serverTime: Date.now(),
        heartbeatMs: 10_000,
        simulated: false,
      });

      // 1) HTTP 500 clears markPending
      chart.setSeries(btcSeries("1m"));
      await flushMicrotasks();
      expect(chart.markPendingCalls).toBe(1);
      expect(chart.clearPendingCalls).toBe(1);
      expect(chart.pendingRanges.size).toBe(0);

      // 2) AbortError clears markPending (both explicit AbortError and abort on close)
      mode = "abort";
      chart.emitNeedData("scroll-back", 1_797_148_200, 1_797_148_500);
      expect(chart.markPendingCalls).toBe(2);
      expect(chart.pendingRanges.size).toBe(1);

      conn.close();
      await flushMicrotasks();
      expect(chart.clearPendingCalls).toBe(2);
      expect(chart.pendingRanges.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("aborts superseded fetches on 1m -> 5m -> 1m rapid switch and forwards captured ev.key on resolution", async () => {
      interface PendingFetch {
        readonly url: string;
        readonly tf: string;
        readonly signal: AbortSignal | undefined;
        abortEvents: number;
        resolve: (res: Response) => void;
      }
      const pendingFetches: PendingFetch[] = [];

      globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const tf = new URL(url, "http://localhost").searchParams.get("tf") ?? "";
        return new Promise<Response>((resolve) => {
          const entry: PendingFetch = {
            url,
            tf,
            signal: init?.signal ?? undefined,
            abortEvents: 0,
            resolve,
          };
          init?.signal?.addEventListener("abort", () => {
            entry.abortEvents++;
          });
          pendingFetches.push(entry);
        });
      }) as unknown as typeof fetch;

      const chart = new MockChart();
      const conn = connectFeed(chart, {
        streamUrl: "wss://relay.test/v1/stream",
        historyUrl: "/v1/history",
      });

      const ws = MockWebSocket.instances[0]!;
      ws.emitOpen();
      ws.emitServerMsg({
        type: "hello",
        v: PROTOCOL_VERSION,
        epoch: "ep-1",
        serverTime: Date.now(),
        heartbeatMs: 10_000,
        simulated: false,
      });

      const k1mA = chart.setSeries(btcSeries("1m"));
      const k5m = chart.setTimeframe("5m");
      const k1mB = chart.setTimeframe("1m");

      expect(k1mA).not.toBe(k1mB);
      expect(pendingFetches).toHaveLength(3);
      expect(pendingFetches[0]!.tf).toBe("1m");
      expect(pendingFetches[0]!.signal?.aborted).toBe(true);
      expect(pendingFetches[0]!.abortEvents).toBe(1);

      expect(pendingFetches[1]!.tf).toBe("5m");
      expect(pendingFetches[1]!.signal?.aborted).toBe(true);
      expect(pendingFetches[1]!.abortEvents).toBe(1);

      expect(pendingFetches[2]!.tf).toBe("1m");
      expect(pendingFetches[2]!.signal?.aborted).toBe(false);
      expect([...chart.pendingRanges.values()].every((r) => r.key === k1mB)).toBe(true);

      // Resolve current 1m request
      const t0 = 1_797_148_500;
      pendingFetches[2]!.resolve(
        makeJsonResponse({
          sym: "BTC/USD",
          tf: "1m",
          asOf: t0 * 1000 + 60_000,
          absentMeans: "unknown",
          coverage: { from: t0, to: t0 },
          bars: [[t0, 100, 105, 95, 102, null]],
          exhausted: false,
        } satisfies HistoryResponse),
      );
      await flushMicrotasks();
      expect(chart.pendingRanges.size).toBe(0);
      expect(chart.store!.first()!.c).toBe(102);

      // Even if a stale 5m response still resolves despite abort, it carries original k5m key
      // so the chart drops it safely as stale.
      pendingFetches[1]!.resolve(
        makeJsonResponse({
          sym: "BTC/USD",
          tf: "5m",
          asOf: t0 * 1000 + 300_000,
          absentMeans: "unknown",
          coverage: { from: t0, to: t0 },
          bars: [[t0, 999, 999, 999, 999, null]],
          exhausted: false,
        } satisfies HistoryResponse),
      );
      await flushMicrotasks();

      expect(chart.mergeHistoryCalls).toContainEqual({ key: k1mB, bars: 1 });
      expect(chart.mergeHistoryCalls).toContainEqual({ key: k5m, bars: 1 });
      expect(chart.store!.stats.staleDropped).toBe(1);
      expect(chart.store!.first()!.c).toBe(102);

      conn.close();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("enforces one-way teardown: chart.destroy() cleans everything; conn.close() preserves chart", async () => {
      // 1) chart.destroy() mid-fetch + mid-backoff closes socket, aborts fetch, cancels all timers (pending === 0)
      {
        const abortSignals: AbortSignal[] = [];
        globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.signal) abortSignals.push(init.signal);
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true },
            );
          });
        }) as unknown as typeof fetch;

        const chart = new MockChart();
        const conn = connectFeed(chart, {
          streamUrl: "wss://relay.test/v1/stream",
          historyUrl: "/v1/history",
        });

        const ws = MockWebSocket.instances[0]!;
        ws.emitOpen();
        ws.emitServerMsg({
          type: "hello",
          v: PROTOCOL_VERSION,
          epoch: "ep-1",
          serverTime: Date.now(),
          heartbeatMs: 10_000,
          simulated: false,
        });

        chart.setSeries(btcSeries("1m"));
        // Trigger reconnect backoff timer while fetch is still in flight
        ws.emitClose(1006);
        expect(conn.state).toBe("reconnecting");
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        expect(abortSignals[0]?.aborted).toBe(false);

        chart.destroy();
        await flushMicrotasks();

        expect(chart.destroyed).toBe(true);
        expect(conn.state).toBe("closed");
        expect(ws.readyState).toBe(MockWebSocket.CLOSED);
        expect(abortSignals[0]?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      }

      // 2) conn.close() closes socket, aborts fetch, cancels timers, and leaves chart intact
      {
        MockWebSocket.instances = [];
        const abortSignals: AbortSignal[] = [];
        globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.signal) abortSignals.push(init.signal);
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true },
            );
          });
        }) as unknown as typeof fetch;

        const chart = new MockChart();
        const conn = connectFeed(chart, {
          streamUrl: "wss://relay.test/v1/stream",
          historyUrl: "/v1/history",
        });

        const ws = MockWebSocket.instances[0]!;
        ws.emitOpen();
        ws.emitServerMsg({
          type: "hello",
          v: PROTOCOL_VERSION,
          epoch: "ep-1",
          serverTime: Date.now(),
          heartbeatMs: 10_000,
          simulated: false,
        });

        chart.setSeries(btcSeries("1m"));
        ws.emitServerMsg({ type: "tick", sym: "BTC/USD", ts: Date.now() + 1000, p: 48_100, seq: 1 });
        expect(vi.getTimerCount()).toBeGreaterThan(0);

        conn.close();
        conn.close(); // idempotent
        await flushMicrotasks();

        expect(conn.state).toBe("closed");
        expect(ws.closeCalls).toBe(1);
        expect(ws.readyState).toBe(MockWebSocket.CLOSED);
        expect(abortSignals[0]?.aborted).toBe(true);
        expect(chart.pendingRanges.size).toBe(0);
        expect(chart.destroyed).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      }
    });
  });

  describe("connectChaosFeed", () => {
    it("exposes chaos controls (setConfig, triggerPartition, injectEpochRestart, getMetrics) and cleans up all chaos timers on destroy and close", async () => {
      const historyRequests: string[] = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        historyRequests.push(url);
        const parsed = new URL(url, "http://localhost");
        const from = Number(parsed.searchParams.get("from"));
        const to = Number(parsed.searchParams.get("to"));
        const resp: HistoryResponse = {
          sym: "BTC/USD",
          tf: "1m",
          asOf: Date.now(),
          absentMeans: "unknown",
          coverage: { from, to },
          bars: [[alignTime(to, parseTimeframe("1m")), 48_000, 48_100, 47_950, 48_050, null]],
          exhausted: false,
        };
        return makeJsonResponse(resp);
      }) as unknown as typeof fetch;

      const chart = new MockChart();
      const conn = connectChaosFeed(
        chart,
        {
          streamUrl: "wss://relay.test/v1/stream",
          historyUrl: "/v1/history",
        },
        {
          enabled: false,
          duplicateProb: 0,
          reorderWindowMs: 0,
          dropProb: 0,
        },
      );

      const ws1 = MockWebSocket.instances[0]!;
      ws1.emitOpen();
      ws1.emitServerMsg({
        type: "hello",
        v: PROTOCOL_VERSION,
        epoch: "ep-1",
        serverTime: Date.now(),
        heartbeatMs: 10_000,
        simulated: false,
      });
      await flushMicrotasks();

      chart.setSeries(btcSeries("1m"));
      await flushMicrotasks();
      expect(conn.state).toBe("live");

      // setConfig enables duplication + reorder
      conn.chaos.setConfig({ enabled: true, duplicateProb: 1, reorderWindowMs: 200, dropProb: 0 });
      expect(conn.chaos.getConfig()).toMatchObject({
        enabled: true,
        duplicateProb: 1,
        reorderWindowMs: 200,
        dropProb: 0,
      });

      ws1.emitServerMsg({
        type: "tick",
        sym: "BTC/USD",
        ts: Date.now() + 1_000,
        p: 48_111,
        seq: 1,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(chart.store!.last()!.c).toBe(48_111);

      const metricsBefore = conn.chaos.getMetrics();
      expect(metricsBefore.passed).toBeGreaterThanOrEqual(2); // hello + tick
      expect(metricsBefore.duplicated).toBe(1);

      // injectEpochRestart injects new hello epoch and triggers backfill history request
      const reqsBeforeRestart = historyRequests.length;
      conn.chaos.injectEpochRestart();
      await flushMicrotasks();
      expect(conn.chaos.getMetrics().epochRestarts).toBe(1);
      expect(historyRequests.length).toBeGreaterThan(reqsBeforeRestart);

      // triggerPartition closes active socket and schedules partition expiry timer
      conn.chaos.triggerPartition(2_000);
      expect(conn.chaos.getMetrics().partitions).toBe(1);
      expect(conn.state).toBe("reconnecting");
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      // Verify chart.destroy() mid-partition cancels ALL chaos + driver timers (pending === 0)
      chart.destroy();
      await flushMicrotasks();
      expect(chart.destroyed).toBe(true);
      expect(conn.state).toBe("closed");
      expect(vi.getTimerCount()).toBe(0);

      // Verify conn.close() mid-partition + mid-reorder also cancels ALL timers without destroying chart
      MockWebSocket.instances = [];
      const chart2 = new MockChart();
      const conn2 = connectChaosFeed(
        chart2,
        {
          streamUrl: "wss://relay.test/v1/stream",
          historyUrl: "/v1/history",
        },
        {
          enabled: true,
          duplicateProb: 0,
          reorderWindowMs: 5_000,
          dropProb: 0,
        },
      );
      const ws2 = MockWebSocket.instances[0]!;
      ws2.emitOpen();
      ws2.emitServerMsg({
        type: "hello",
        v: PROTOCOL_VERSION,
        epoch: "ep-1",
        serverTime: Date.now(),
        heartbeatMs: 10_000,
        simulated: false,
      });
      await flushMicrotasks();
      chart2.setSeries(btcSeries("1m"));
      await flushMicrotasks();
      ws2.emitServerMsg({
        type: "tick",
        sym: "BTC/USD",
        ts: Date.now() + 1_000,
        p: 48_222,
        seq: 1,
      });
      conn2.chaos.triggerPartition(30_000);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      conn2.close();
      await flushMicrotasks();
      expect(conn2.state).toBe("closed");
      expect(chart2.destroyed).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
