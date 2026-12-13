/**
 * Feed session state machine (WS6 implements the driver). The transition
 * table below IS the spec: a pure function from (state, event) to
 * (state, effects). Effects are performed by a driver that owns the socket
 * and timers via the injected Scheduler, so the machine is testable with a
 * manual clock and portable as-is.
 *
 *   idle ──connect──▶ connecting ──hello──▶ resyncing ──backfillDone──▶ live
 *                         │                    ▲                          │
 *                    socketClosed              │                   silence > staleMs
 *                         ▼                    │                          ▼
 *                    reconnecting ──timer──▶ connecting               stale
 *                         ▲                                   (event) ──▶ live
 *                         └──────── socketClosed / silence > deadMs ───────┘
 *
 * Rules:
 *  - This machine tracks TRANSPORT health only. Any message, heartbeats included, counts as life. Per-symbol
 *    quote age is tracked by the chart from tick times (StatusEvent.freshness), because a healthy socket
 *    can carry a stalled instrument.
 *  - "live" is only entered after the gap since the last seen event is backfilled.
 *  - Backoff: min(30 s, 500 ms * 2^attempt) with full jitter; attempt resets on reaching live.
 *  - A seq jump inside one epoch triggers resyncing without dropping the socket.
 *  - A new epoch in hello invalidates all lastSeq values (relay restarted).
 *  - close() from any state goes to "closed" and cancels every timer. Terminal.
 */
import type { ChartApi } from "../api.js";
import type { FeedState } from "../types.js";

export type FeedEvent =
  | { readonly kind: "connect" }
  | { readonly kind: "socketOpen" }
  | { readonly kind: "hello"; readonly epoch: string }
  | { readonly kind: "message"; readonly atMs: number }
  | { readonly kind: "seqGap"; readonly sym: string; readonly expected: number; readonly got: number }
  | { readonly kind: "backfillDone" }
  | { readonly kind: "backfillFailed"; readonly error: string }
  | { readonly kind: "silenceCheck"; readonly nowMs: number }
  | { readonly kind: "socketClosed"; readonly code: number }
  | { readonly kind: "retryTimer" }
  | { readonly kind: "close" };

export type FeedEffect =
  | { readonly kind: "openSocket" }
  | { readonly kind: "closeSocket" }
  | { readonly kind: "sendSubscribe"; readonly resume: boolean }
  | { readonly kind: "requestBackfill"; readonly sinceMs: number | null }
  | { readonly kind: "scheduleRetry"; readonly delayMs: number }
  | { readonly kind: "cancelTimers" }
  | { readonly kind: "emitState"; readonly state: FeedState };

export interface FeedMachineState {
  readonly state: FeedState;
  readonly epoch: string | null;
  readonly attempt: number;
  readonly lastEventMs: number | null;
}

export interface FeedTimings {
  /** No message for this long while live → "stale". Default 3 × heartbeat. */
  readonly staleMs: number;
  /** No message for this long → drop socket and reconnect. Default 6 × heartbeat. */
  readonly deadMs: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
}

export const DEFAULT_FEED_TIMINGS: FeedTimings = {
  staleMs: 30_000,
  deadMs: 60_000,
  backoffBaseMs: 500,
  backoffMaxMs: 30_000,
};

/** Signature WS6 implements and tests exhaustively. `random` is injected for deterministic jitter in tests. */
export type FeedTransition = (
  s: FeedMachineState,
  e: FeedEvent,
  timings: FeedTimings,
  random: () => number,
) => { readonly next: FeedMachineState; readonly effects: readonly FeedEffect[] };

/**
 * Connection between one relay and one chart (WS6 implements `connectFeed`). Ownership is one-way:
 *   - The connection owns its socket, timers (via the Scheduler) and in-flight fetches (AbortController).
 *   - It subscribes to the chart's "destroy" event and closes itself; close() never destroys the chart.
 *   - It answers the chart's needData events with mergeHistory(key, page), carrying the event's key, so a
 *     response for a superseded series is rejected by the chart, not raced by the connection.
 *   - On a timeframe or symbol change it unsubscribes old symbols and aborts fetches for old keys.
 * Teardown test (AC-CLEAN-02): destroy the chart mid-fetch, mid-backoff and mid-pinch; the socket is closed,
 * fetches are aborted, and scheduler.pending returns to 0.
 */
export interface FeedConnection {
  readonly state: FeedState;
  close(): void;
}

export interface ConnectFeedOptions {
  /** wss://.../v1/stream */
  readonly streamUrl: string;
  /** https://.../v1/history */
  readonly historyUrl: string;
  readonly timings?: Partial<FeedTimings>;
}

export type ConnectFeed = (chart: ChartApi, options: ConnectFeedOptions) => FeedConnection;
