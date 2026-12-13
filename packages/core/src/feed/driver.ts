/**
 * Transport-agnostic feed driver (WS6).
 *
 * Connects a ChartApi instance to a relay via injected socket, history, clock,
 * scheduler, and RNG capabilities. Strictly platform-free: zero DOM, timers,
 * WebSocket, or fetch globals.
 *
 * Ownership is one-way (docs/04-api.md, session.ts):
 *   - The driver owns its socket, scheduler timers, and in-flight history requests.
 *   - Subscribes to chart "needData" and "destroy" immediately upon creation.
 *   - close() releases all driver resources; it never calls chart.destroy().
 */
import type { ChartApi, HistoryPage, NeedDataEvent, SeriesKey, Unsubscribe } from "../api.js";
import type { Cancel, Clock, Scheduler } from "../host.js";
import { alignTime, bucketEnd, parseTimeframe, type Timeframe } from "../time/timeframe.js";
import type { Bar, BarUpdate, SeriesDescriptor, Tick } from "../types.js";
import { initialFeedMachineState, feedTransition } from "./machine.js";
import {
  type ClientMsg,
  type HistoryResponse,
  parseServerMessage,
  type ServerMsg,
} from "./protocol.js";
import {
  DEFAULT_FEED_TIMINGS,
  type FeedConnection,
  type FeedEvent,
  type FeedEffect,
  type FeedMachineState,
  type FeedTimings,
} from "./session.js";

export interface FeedSocketHandle {
  send(data: string): void;
  close(): void;
}

export type FeedSocketFactory = (
  url: string,
  handlers: {
    onOpen(): void;
    onMessage(frame: string): void;
    onClose(code: number): void;
    onError(message: string): void;
  },
) => FeedSocketHandle;

export interface HistoryRequestParams {
  readonly sym: string;
  readonly tf: string;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}

export type HistoryPageRequester = (
  params: HistoryRequestParams,
  registerAbort: (abort: () => void) => void,
) => Promise<HistoryResponse>;

export interface FeedDriverHost {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: () => number;
}

export interface FeedDriverDeps {
  readonly streamUrl: string;
  readonly historyUrl: string;
  readonly openSocket: FeedSocketFactory;
  readonly requestHistory: HistoryPageRequester;
  readonly timings?: Partial<FeedTimings>;
}

const HISTORY_PAGE_LIMIT = 5000;
const RECONNECT_BACKFILL_WINDOW_SEC = 1800;
const POST_CLOSE_RECONCILE_DELAY_MS = 3000;

export function historyResponseToPage(resp: HistoryResponse): HistoryPage {
  const bars: Bar[] = resp.bars.map(([t, o, h, l, c, v]) => ({
    t,
    o,
    h,
    l,
    c,
    v: v === null ? Number.NaN : v,
  }));
  return {
    bars,
    asOf: resp.asOf,
    ...(resp.cutoff !== undefined ? { cutoff: resp.cutoff } : {}),
    ...(resp.coverage !== undefined ? { coverage: resp.coverage } : {}),
    ...(resp.absentMeans !== undefined ? { absentMeans: resp.absentMeans } : {}),
    ...(resp.exhausted !== undefined ? { exhausted: resp.exhausted } : {}),
  };
}

interface ActiveSeries {
  readonly key: SeriesKey;
  readonly series: SeriesDescriptor;
  readonly tf: Timeframe | null;
}

interface InFlightRequest {
  readonly id: number;
  readonly key: SeriesKey;
  readonly isBackfill: boolean;
  aborted: boolean;
  settled: boolean;
  abortFn: (() => void) | null;
  readonly clearPendingOnce: () => void;
}

function tryParseTimeframe(tf: string): Timeframe | null {
  try {
    return parseTimeframe(tf);
  } catch {
    return null;
  }
}

export function createFeedDriver(chart: ChartApi, host: FeedDriverHost, deps: FeedDriverDeps): FeedConnection {
  const timings: FeedTimings = {
    staleMs: deps.timings?.staleMs ?? DEFAULT_FEED_TIMINGS.staleMs,
    deadMs: deps.timings?.deadMs ?? DEFAULT_FEED_TIMINGS.deadMs,
    backoffBaseMs: deps.timings?.backoffBaseMs ?? DEFAULT_FEED_TIMINGS.backoffBaseMs,
    backoffMaxMs: deps.timings?.backoffMaxMs ?? DEFAULT_FEED_TIMINGS.backoffMaxMs,
  };

  let machineState: FeedMachineState = initialFeedMachineState();
  let closed = false;
  let closing = false;
  let socket: FeedSocketHandle | null = null;
  let socketSeq = 0;
  let pendingOutbound: { readonly seq: number; readonly frames: string[] } | null = null;
  let helloReceivedOnSocket = false;
  let currentEpoch: string | null = null;
  let needsReconnectBackfill = false;

  let active: ActiveSeries | null = null;
  const lastSeq = new Map<string, number>();

  let retryCancel: Cancel | null = null;
  let silenceCancel: Cancel | null = null;
  const reconcileTimers = new Map<string, Cancel>();
  const reconciledBuckets = new Set<string>();

  let nextReqId = 1;
  const inFlight = new Map<number, InFlightRequest>();
  let pendingBackfills = 0;

  const eventQueue: FeedEvent[] = [];
  let dispatching = false;

  function sendClientMsg(msg: ClientMsg): void {
    const payload = JSON.stringify(msg);
    if (socket !== null) {
      socket.send(payload);
    } else if (pendingOutbound !== null && pendingOutbound.seq === socketSeq) {
      pendingOutbound.frames.push(payload);
    }
  }

  function sendSubscribeForActive(resume: boolean): void {
    if (active === null) return;
    const sym = active.series.symbol;
    const seq = lastSeq.get(sym);
    if (resume && currentEpoch !== null && seq !== undefined) {
      sendClientMsg({
        type: "subscribe",
        syms: [sym],
        resume: { epoch: currentEpoch, lastSeq: { [sym]: seq } },
      });
    } else {
      sendClientMsg({ type: "subscribe", syms: [sym] });
    }
  }

  function cancelRetryTimer(): void {
    if (retryCancel !== null) {
      const cancel = retryCancel;
      retryCancel = null;
      cancel();
    }
  }

  function cancelSilenceTimer(): void {
    if (silenceCancel !== null) {
      const cancel = silenceCancel;
      silenceCancel = null;
      cancel();
    }
  }

  function cancelReconcileTimers(): void {
    for (const cancel of reconcileTimers.values()) {
      cancel();
    }
    reconcileTimers.clear();
  }

  function cancelAllTimers(): void {
    cancelRetryTimer();
    cancelSilenceTimer();
    cancelReconcileTimers();
  }

  function ensureSilenceTimer(): void {
    cancelSilenceTimer();
    if (closed) return;
    if (machineState.state !== "live" && machineState.state !== "stale") return;
    if (machineState.lastEventMs === null) return;

    const targetMs =
      machineState.state === "live"
        ? machineState.lastEventMs + Math.min(timings.staleMs, timings.deadMs)
        : machineState.lastEventMs + timings.deadMs;
    const delayMs = Math.max(0, targetMs - host.clock.now());

    silenceCancel = host.scheduler.setTimer(delayMs, () => {
      silenceCancel = null;
      if (closed) return;
      dispatch({ kind: "silenceCheck", nowMs: host.clock.now() });
    });
  }

  function abortRequest(req: InFlightRequest): void {
    if (req.aborted) return;
    req.aborted = true;
    req.clearPendingOnce();
    if (req.abortFn !== null) {
      const fn = req.abortFn;
      req.abortFn = null;
      try {
        fn();
      } catch {
        // Ignore abort hook errors during teardown/switch.
      }
    }
  }

  function abortRequestsWhere(predicate: (req: InFlightRequest) => boolean): void {
    for (const req of [...inFlight.values()]) {
      if (predicate(req)) {
        abortRequest(req);
      }
    }
  }

  function startHistoryRequest(
    key: SeriesKey,
    series: SeriesDescriptor,
    from: number,
    to: number,
    isBackfill: boolean,
  ): void {
    if (closed) return;
    const id = nextReqId++;
    const clearPending = chart.markPending(key, from, to);
    let cleared = false;
    const clearPendingOnce = () => {
      if (cleared) return;
      cleared = true;
      clearPending();
    };

    const req: InFlightRequest = {
      id,
      key,
      isBackfill,
      aborted: false,
      settled: false,
      abortFn: null,
      clearPendingOnce,
    };
    inFlight.set(id, req);
    if (isBackfill) {
      pendingBackfills++;
    }

    const registerAbort = (fn: () => void) => {
      req.abortFn = fn;
      if (req.aborted) {
        req.abortFn = null;
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };

    let promise: Promise<HistoryResponse>;
    try {
      promise = deps.requestHistory(
        {
          sym: series.symbol,
          tf: series.timeframe,
          from,
          to,
          limit: HISTORY_PAGE_LIMIT,
        },
        registerAbort,
      );
    } catch (err) {
      req.settled = true;
      inFlight.delete(id);
      clearPendingOnce();
      if (isBackfill) {
        pendingBackfills = Math.max(0, pendingBackfills - 1);
        if (!closed && !req.aborted && machineState.state === "resyncing") {
          dispatch({ kind: "backfillFailed", error: String(err) });
        }
      }
      return;
    }

    void promise.then(
      (resp) => {
        req.settled = true;
        inFlight.delete(id);
        clearPendingOnce();
        if (!closed) {
          chart.mergeHistory(key, historyResponseToPage(resp));
        }
        if (isBackfill) {
          pendingBackfills = Math.max(0, pendingBackfills - 1);
          if (!closed && pendingBackfills === 0 && machineState.state === "resyncing") {
            needsReconnectBackfill = false;
            dispatch({ kind: "backfillDone" });
          }
        }
      },
      (err) => {
        req.settled = true;
        inFlight.delete(id);
        clearPendingOnce();
        if (isBackfill) {
          pendingBackfills = Math.max(0, pendingBackfills - 1);
          if (closed) return;
          if (req.aborted) {
            if (pendingBackfills === 0 && machineState.state === "resyncing" && active !== null && active.key !== key) {
              needsReconnectBackfill = false;
              dispatch({ kind: "backfillDone" });
            }
            return;
          }
          if (machineState.state === "resyncing") {
            dispatch({ kind: "backfillFailed", error: err instanceof Error ? err.message : String(err) });
          }
        }
      },
    );
  }

  function triggerBackfillForActive(sinceMs: number | null): void {
    if (closed) return;
    if (active === null) {
      needsReconnectBackfill = false;
      if (machineState.state === "resyncing") {
        dispatch({ kind: "backfillDone" });
      }
      return;
    }
    const nowSec = Math.ceil(host.clock.now() / 1000);
    const recentFrom = Math.max(0, nowSec - RECONNECT_BACKFILL_WINDOW_SEC);
    const sinceFrom = sinceMs !== null ? Math.floor(sinceMs / 1000) : recentFrom;
    const rawFrom = Math.min(recentFrom, sinceFrom);
    const from = active.tf !== null ? alignTime(rawFrom, active.tf) : rawFrom;
    const to = Math.max(from, nowSec);
    startHistoryRequest(active.key, active.series, from, to, true);
  }

  function schedulePostCloseReconcile(target: ActiveSeries, tickTsMs: number): void {
    if (closed || target.tf === null || target.tf.unit==="s") return;
    const tickSec = Math.floor(tickTsMs / 1000);
    const openSec = alignTime(tickSec, target.tf);
    const closeSec = bucketEnd(openSec, target.tf);
    const recKey = `${target.key}|${openSec}`;
    if (reconcileTimers.has(recKey) || reconciledBuckets.has(recKey)) return;

    const reconcileAtMs = closeSec * 1000 + POST_CLOSE_RECONCILE_DELAY_MS;
    const delayMs = Math.max(0, reconcileAtMs - host.clock.now());
    const cancel = host.scheduler.setTimer(delayMs, () => {
      reconcileTimers.delete(recKey);
      reconciledBuckets.add(recKey);
      if (closed || active === null || active.key !== target.key) return;
      startHistoryRequest(target.key, target.series, openSec, closeSec, false);
    });
    reconcileTimers.set(recKey, cancel);
  }

  function closeCurrentSocket(): void {
    socketSeq++;
    helloReceivedOnSocket = false;
    pendingOutbound = null;
    if (socket !== null) {
      const s = socket;
      socket = null;
      try {
        s.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  function openNewSocket(): void {
    closeCurrentSocket();
    if (closed) return;

    const mySeq = socketSeq;
    let closedDuringOpen = false;
    pendingOutbound = { seq: mySeq, frames: [] };

    const handle = deps.openSocket(deps.streamUrl, {
      onOpen: () => {
        if (closed || mySeq !== socketSeq) return;
        dispatch({ kind: "socketOpen" });
      },
      onMessage: (frame: string) => {
        if (closed || mySeq !== socketSeq) return;
        handleFrame(frame);
      },
      onClose: (code: number) => {
        if (closed || mySeq !== socketSeq) return;
        closedDuringOpen = true;
        socket = null;
        helloReceivedOnSocket = false;
        pendingOutbound = null;
        dispatch({ kind: "socketClosed", code });
      },
      onError: () => {
        // Errors are non-fatal; transport recovery relies on onClose / silence watchdog.
      },
    });

    const outbound = pendingOutbound;
    pendingOutbound = null;

    if (
      closed ||
      closedDuringOpen ||
      mySeq !== socketSeq ||
      machineState.state === "reconnecting" ||
      machineState.state === "closed"
    ) {
      try {
        handle.close();
      } catch {
        // Ignore close errors.
      }
      return;
    }

    socket = handle;
    if (outbound !== null && outbound.seq === mySeq) {
      for (const frame of outbound.frames) {
        socket.send(frame);
      }
    }
  }

  function runEffect(effect: FeedEffect): void {
    switch (effect.kind) {
      case "openSocket":
        openNewSocket();
        break;
      case "closeSocket":
        closeCurrentSocket();
        break;
      case "sendSubscribe":
        sendSubscribeForActive(effect.resume);
        break;
      case "requestBackfill":
        if (!needsReconnectBackfill && effect.sinceMs === null) {
          if (machineState.state === "resyncing") {
            dispatch({ kind: "backfillDone" });
          }
        } else {
          triggerBackfillForActive(effect.sinceMs);
        }
        break;
      case "scheduleRetry":
        cancelRetryTimer();
        retryCancel = host.scheduler.setTimer(effect.delayMs, () => {
          retryCancel = null;
          if (closed) return;
          dispatch({ kind: "retryTimer" });
        });
        break;
      case "cancelTimers":
        cancelAllTimers();
        break;
      case "emitState":
        chart.setTransportState(effect.state);
        break;
    }
  }

  function dispatch(event: FeedEvent): void {
    if (closed && event.kind !== "close") return;
    eventQueue.push(event);
    if (dispatching) return;

    dispatching = true;
    try {
      while (eventQueue.length > 0) {
        const ev = eventQueue.shift()!;
        if (machineState.state === "closed") {
          eventQueue.length = 0;
          break;
        }
        const prevState = machineState.state;
        const { next, effects } = feedTransition(machineState, ev, timings, host.random);
        machineState = next;

        if (
          (prevState !== "reconnecting" && next.state === "reconnecting") ||
          ev.kind === "seqGap" ||
          ev.kind === "backfillFailed"
        ) {
          needsReconnectBackfill = true;
        }
        if (prevState !== "reconnecting" && next.state === "reconnecting") {
          abortRequestsWhere((r) => r.isBackfill);
        }

        for (const effect of effects) {
          runEffect(effect);
          if (ev.kind !== "close" && machineState.state === "closed") break;
        }

        if (machineState.state === "live" || machineState.state === "stale") {
          ensureSilenceTimer();
        }
      }
    } finally {
      dispatching = false;
    }
  }

  function handleMessage(msg: ServerMsg): void {
    const nowMs = host.clock.now();

    switch (msg.type) {
      case "hello": {
        const prevEpoch = currentEpoch;
        const epochChanged = prevEpoch !== null && msg.epoch !== prevEpoch;
        if (msg.epoch !== currentEpoch) {
          lastSeq.clear();
          currentEpoch = msg.epoch;
        }
        helloReceivedOnSocket = true;
        chart.setSourceStatus({ simulated: msg.simulated });

        if (machineState.state === "connecting") {
          if (epochChanged) {
            needsReconnectBackfill = true;
          }
          dispatch({ kind: "hello", epoch: msg.epoch });
          dispatch({ kind: "message", atMs: nowMs });
        } else if (machineState.state !== "closed") {
          if (active !== null) {
            sendSubscribeForActive(!epochChanged);
          }
          dispatch({ kind: "message", atMs: nowMs });
          if (epochChanged && active !== null) {
            needsReconnectBackfill = true;
            triggerBackfillForActive(machineState.lastEventMs);
          }
        }
        break;
      }

      case "tick": {
        if (active !== null && msg.sym === active.series.symbol) {
          const prevSeq = lastSeq.get(msg.sym);
          if (prevSeq !== undefined && msg.seq > prevSeq + 1) {
            dispatch({
              kind: "seqGap",
              sym: msg.sym,
              expected: prevSeq + 1,
              got: msg.seq,
            });
          }
          lastSeq.set(msg.sym, prevSeq === undefined ? msg.seq : Math.max(prevSeq, msg.seq));

          dispatch({ kind: "message", atMs: nowMs });

          const tick: Tick = {
            ts: msg.ts,
            p: msg.p,
            seq: msg.seq,
            ...(msg.size !== undefined ? { size: msg.size } : {}),
          };
          chart.pushTicks(active.key, [tick]);
          schedulePostCloseReconcile(active, msg.ts);
        } else {
          dispatch({ kind: "message", atMs: nowMs });
        }
        break;
      }

      case "bar": {
        dispatch({ kind: "message", atMs: nowMs });
        if (active !== null && msg.sym === active.series.symbol && msg.tf === active.series.timeframe) {
          const update: BarUpdate = {
            bar: { t: msg.t, o: msg.o, h: msg.h, l: msg.l, c: msg.c, v: msg.v },
            authority: msg.authority,
            ...(msg.asOf !== undefined ? { asOf: msg.asOf } : {}),
            ...(msg.cutoff !== undefined ? { cutoff: msg.cutoff } : {}),
          };
          chart.pushBars(active.key, [update]);
        }
        break;
      }

      case "status": {
        dispatch({ kind: "message", atMs: nowMs });
        if (msg.sym === undefined || (active !== null && msg.sym === active.series.symbol)) {
          chart.setSourceStatus({ marketOpen: msg.state === "market_closed" ? false : true });
        }
        break;
      }

      case "hb": {
        dispatch({ kind: "message", atMs: nowMs });
        break;
      }

      case "resync": {
        dispatch({ kind: "message", atMs: nowMs });
        if (active !== null && msg.sym === active.series.symbol) {
          const to = Math.max(msg.fromTime, Math.ceil(nowMs / 1000));
          const asBackfill = machineState.state === "resyncing";
          startHistoryRequest(active.key, active.series, msg.fromTime, to, asBackfill);
        }
        break;
      }

      case "error": {
        dispatch({ kind: "message", atMs: nowMs });
        break;
      }
    }
  }

  function handleFrame(frame: string): void {
    const parsed = parseServerMessage(frame);
    if (!parsed.ok) return;
    handleMessage(parsed.msg);
  }

  function onNeedData(ev: NeedDataEvent): void {
    if (closed) return;

    const prev = active;
    const parsedTf = tryParseTimeframe(ev.series.timeframe);
    active = { key: ev.key, series: ev.series, tf: parsedTf };

    if (prev !== null && prev.key !== ev.key) {
      abortRequestsWhere((req) => req.key !== ev.key);
      cancelReconcileTimers();
      reconciledBuckets.clear();
    }

    const symbolChanged = prev === null || prev.series.symbol !== ev.series.symbol;
    if (symbolChanged) {
      if (prev !== null && prev.series.symbol !== ev.series.symbol) {
        lastSeq.delete(prev.series.symbol);
        if (helloReceivedOnSocket) {
          sendClientMsg({ type: "unsubscribe", syms: [prev.series.symbol] });
        }
      }
      if (helloReceivedOnSocket) {
        sendClientMsg({ type: "subscribe", syms: [ev.series.symbol] });
      }
    }

    startHistoryRequest(ev.key, ev.series, ev.from, ev.to, false);
  }

  const unsubNeedData: Unsubscribe = chart.on("needData", onNeedData);
  const unsubDestroy: Unsubscribe = chart.on("destroy", () => {
    close();
  });

  function close(): void {
    if (closed || closing) return;
    closing = true;
    dispatch({ kind: "close" });
    closed = true;
    unsubNeedData();
    unsubDestroy();
    abortRequestsWhere(() => true);
    inFlight.clear();
    pendingBackfills = 0;
    cancelAllTimers();
    reconciledBuckets.clear();
    closeCurrentSocket();
  }

  // Kick off the initial connection immediately.
  dispatch({ kind: "connect" });

  return {
    get state() {
      return machineState.state;
    },
    close,
  };
}
