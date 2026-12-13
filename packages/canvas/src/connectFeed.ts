/**
 * Browser feed connectors built solely on `@tape-b-bars/core` public APIs.
 *
 * Connects any `ChartApi` instance (DOM canvas or headless) to a relay via
 * browser `WebSocket` and `fetch`, with a counting `Scheduler` that tracks
 * live timer and frame handles cleanly.
 */
import {
  type Cancel,
  type ChaosConfig,
  type ChaosController,
  type ChartApi,
  type Clock,
  type ConnectFeedOptions,
  createChaosSocketFactory,
  createFeedDriver,
  type FeedConnection,
  type Scheduler,
} from "@tape-b-bars/core";
import { createBrowserHistoryRequester, createBrowserSocketFactory } from "./wsTransport.js";

const FALLBACK_FRAME_MS = 16;

function currentHighResMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * Counting `Scheduler` using `requestAnimationFrame`/`cancelAnimationFrame` in
 * browsers (with `setTimeout`/`clearTimeout` fallback in Node environments) and
 * `setTimeout`/`clearTimeout` for one-shot timers.
 */
export function createCountingScheduler(): Scheduler {
  let pendingCount = 0;

  const requestFrame: Scheduler["requestFrame"] = (cb) => {
    let active = true;
    pendingCount++;

    if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
      let rafId: ReturnType<typeof requestAnimationFrame>;
      try {
        rafId = requestAnimationFrame((frameTimeMs: number) => {
          if (!active) return;
          active = false;
          pendingCount = Math.max(0, pendingCount - 1);
          cb(frameTimeMs);
        });
      } catch (err) {
        if (active) {
          active = false;
          pendingCount = Math.max(0, pendingCount - 1);
        }
        throw err;
      }

      return () => {
        if (!active) return;
        active = false;
        pendingCount = Math.max(0, pendingCount - 1);
        cancelAnimationFrame(rafId);
      };
    }

    let timerId: ReturnType<typeof setTimeout>;
    try {
      timerId = setTimeout(() => {
        if (!active) return;
        active = false;
        pendingCount = Math.max(0, pendingCount - 1);
        cb(currentHighResMs());
      }, FALLBACK_FRAME_MS);
    } catch (err) {
      if (active) {
        active = false;
        pendingCount = Math.max(0, pendingCount - 1);
      }
      throw err;
    }

    return () => {
      if (!active) return;
      active = false;
      pendingCount = Math.max(0, pendingCount - 1);
      clearTimeout(timerId);
    };
  };

  const setTimer: Scheduler["setTimer"] = (ms, cb) => {
    const delayMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    let active = true;
    pendingCount++;

    let timerId: ReturnType<typeof setTimeout>;
    try {
      timerId = setTimeout(() => {
        if (!active) return;
        active = false;
        pendingCount = Math.max(0, pendingCount - 1);
        cb();
      }, delayMs);
    } catch (err) {
      if (active) {
        active = false;
        pendingCount = Math.max(0, pendingCount - 1);
      }
      throw err;
    }

    return () => {
      if (!active) return;
      active = false;
      pendingCount = Math.max(0, pendingCount - 1);
      clearTimeout(timerId);
    };
  };

  return {
    requestFrame,
    setTimer,
    get pending(): number {
      return pendingCount;
    },
  };
}

function createWallClock(): Clock {
  return {
    now: () => Date.now(),
  };
}

/**
 * Connect a `ChartApi` instance to a Tape B Bars relay using browser
 * `WebSocket` and `fetch`. Ownership is one-way: `chart.destroy()` closes the
 * feed connection; `connection.close()` never destroys the chart.
 */
export function connectFeed(chart: ChartApi, options: ConnectFeedOptions): FeedConnection {
  const clock = createWallClock();
  const scheduler = createCountingScheduler();

  return createFeedDriver(
    chart,
    {
      clock,
      scheduler,
      random: () => Math.random(),
    },
    {
      streamUrl: options.streamUrl,
      historyUrl: options.historyUrl,
      openSocket: createBrowserSocketFactory(),
      requestHistory: createBrowserHistoryRequester(options.historyUrl),
      ...(options.timings !== undefined ? { timings: options.timings } : {}),
    },
  );
}

/**
 * Connect a `ChartApi` instance through `createChaosSocketFactory` so the demo
 * and test harnesses can inject drops, duplicates, reordering, bursts,
 * partitions, and relay epoch restarts.
 */
export function connectChaosFeed(
  chart: ChartApi,
  options: ConnectFeedOptions,
  initialChaos?: Partial<ChaosConfig>,
): FeedConnection & { readonly chaos: ChaosController } {
  const clock = createWallClock();
  const scheduler = createCountingScheduler();
  const random = (): number => Math.random();
  const innerSocket = createBrowserSocketFactory();
  const { openSocket, controller } = createChaosSocketFactory(innerSocket, scheduler, random, initialChaos);

  let cleanedUp = false;
  let driver: FeedConnection | null = null;
  let unsubDestroy: Cancel | null = null;

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (unsubDestroy !== null) {
      const unsub = unsubDestroy;
      unsubDestroy = null;
      unsub();
    }
    if (driver !== null) {
      driver.close();
    }
    controller.closeAll();
  };

  // Register before createFeedDriver so chart.destroy() also tears down
  // chaos-level partition/reorder/burst timers immediately.
  unsubDestroy = chart.on("destroy", cleanup);

  driver = createFeedDriver(
    chart,
    {
      clock,
      scheduler,
      random,
    },
    {
      streamUrl: options.streamUrl,
      historyUrl: options.historyUrl,
      openSocket,
      requestHistory: createBrowserHistoryRequester(options.historyUrl),
      ...(options.timings !== undefined ? { timings: options.timings } : {}),
    },
  );

  if (cleanedUp) {
    driver.close();
    controller.closeAll();
  }

  return {
    get state() {
      return driver.state;
    },
    chaos: controller,
    close: cleanup,
  };
}
