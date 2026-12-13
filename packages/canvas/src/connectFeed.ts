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
import { createBrowserScheduler } from "./host.js";
import { createBrowserHistoryRequester, createBrowserSocketFactory } from "./wsTransport.js";

/**
 * Counting `Scheduler` using `requestAnimationFrame`/`cancelAnimationFrame` in
 * browsers (with `setTimeout`/`clearTimeout` fallback in Node environments) and
 * `setTimeout`/`clearTimeout` for one-shot timers.
 */
export function createCountingScheduler(): Scheduler {
  return createBrowserScheduler();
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
