/**
 * Pure feed session state machine (WS6).
 *
 * Implements the transition table specified in `session.ts` as a pure function
 * from (state, event, timings, random) to (next, effects). All I/O, timers,
 * and randomness are injected so the machine is deterministic and platform-free.
 */
import type { FeedEffect, FeedEvent, FeedMachineState, FeedTimings, FeedTransition } from "./session.js";

export function initialFeedMachineState(): FeedMachineState {
  return {
    state: "idle",
    epoch: null,
    attempt: 0,
    lastEventMs: null,
  };
}

/**
 * Full-jitter exponential backoff:
 *   cap = min(backoffMaxMs, backoffBaseMs * 2^attempt)
 *   delay = round(cap * clamp(random(), 0, 1))
 */
export function computeBackoffDelay(attempt: number, timings: FeedTimings, random: () => number): number {
  if (timings.backoffBaseMs <= 0 || timings.backoffMaxMs <= 0) return 0;
  const safeAttempt = Math.max(0, attempt);
  const cap = Math.min(timings.backoffMaxMs, timings.backoffBaseMs * 2 ** safeAttempt);
  const r = random();
  const unit = Number.isFinite(r) ? Math.max(0, Math.min(1, r)) : 0;
  return Math.round(cap * unit);
}

function reconnectFromSocketClosed(
  s: FeedMachineState,
  timings: FeedTimings,
  random: () => number,
): { readonly next: FeedMachineState; readonly effects: readonly FeedEffect[] } {
  const delayMs = computeBackoffDelay(s.attempt, timings, random);
  return {
    next: { ...s, state: "reconnecting", attempt: s.attempt + 1 },
    effects: [
      { kind: "cancelTimers" },
      { kind: "scheduleRetry", delayMs },
      { kind: "emitState", state: "reconnecting" },
    ],
  };
}

function reconnectFromDeadSilence(
  s: FeedMachineState,
  timings: FeedTimings,
  random: () => number,
): { readonly next: FeedMachineState; readonly effects: readonly FeedEffect[] } {
  const delayMs = computeBackoffDelay(s.attempt, timings, random);
  return {
    next: { ...s, state: "reconnecting", attempt: s.attempt + 1 },
    effects: [
      { kind: "cancelTimers" },
      { kind: "closeSocket" },
      { kind: "scheduleRetry", delayMs },
      { kind: "emitState", state: "reconnecting" },
    ],
  };
}

export const feedTransition: FeedTransition = (
  s: FeedMachineState,
  e: FeedEvent,
  timings: FeedTimings,
  random: () => number,
): { readonly next: FeedMachineState; readonly effects: readonly FeedEffect[] } => {
  if (s.state === "closed") {
    return { next: s, effects: [] };
  }

  if (e.kind === "close") {
    return {
      next: { ...s, state: "closed" },
      effects: [
        { kind: "cancelTimers" },
        { kind: "closeSocket" },
        { kind: "emitState", state: "closed" },
      ],
    };
  }

  switch (s.state) {
    case "idle": {
      if (e.kind === "connect") {
        return {
          next: { ...s, state: "connecting" },
          effects: [
            { kind: "openSocket" },
            { kind: "emitState", state: "connecting" },
          ],
        };
      }
      return { next: s, effects: [] };
    }

    case "connecting": {
      switch (e.kind) {
        case "socketOpen":
          return { next: s, effects: [] };
        case "hello": {
          const sameEpoch = s.epoch !== null && s.epoch === e.epoch;
          return {
            next: {
              state: "resyncing",
              epoch: e.epoch,
              attempt: s.attempt,
              lastEventMs: s.lastEventMs,
            },
            effects: [
              { kind: "sendSubscribe", resume: sameEpoch },
              { kind: "requestBackfill", sinceMs: s.lastEventMs },
              { kind: "emitState", state: "resyncing" },
            ],
          };
        }
        case "socketClosed":
          return reconnectFromSocketClosed(s, timings, random);
        default:
          return { next: s, effects: [] };
      }
    }

    case "resyncing": {
      switch (e.kind) {
        case "backfillDone":
          return {
            next: { ...s, state: "live", attempt: 0 },
            effects: [{ kind: "emitState", state: "live" }],
          };
        case "backfillFailed": {
          const delayMs = computeBackoffDelay(s.attempt, timings, random);
          return {
            next: { ...s, state: "resyncing", attempt: s.attempt + 1 },
            effects: [{ kind: "scheduleRetry", delayMs }],
          };
        }
        case "retryTimer":
          return {
            next: s,
            effects: [{ kind: "requestBackfill", sinceMs: s.lastEventMs }],
          };
        case "message":
          return {
            next: { ...s, lastEventMs: e.atMs },
            effects: [],
          };
        case "socketClosed":
          return reconnectFromSocketClosed(s, timings, random);
        default:
          return { next: s, effects: [] };
      }
    }

    case "live": {
      switch (e.kind) {
        case "message":
          return {
            next: { ...s, state: "live", lastEventMs: e.atMs },
            effects: [],
          };
        case "seqGap":
          return {
            next: { ...s, state: "resyncing" },
            effects: [
              { kind: "requestBackfill", sinceMs: s.lastEventMs },
              { kind: "emitState", state: "resyncing" },
            ],
          };
        case "silenceCheck":
          if (s.lastEventMs !== null && e.nowMs - s.lastEventMs >= timings.deadMs) {
            return reconnectFromDeadSilence(s, timings, random);
          }
          if (s.lastEventMs !== null && e.nowMs - s.lastEventMs >= timings.staleMs) {
            return {
              next: { ...s, state: "stale" },
              effects: [{ kind: "emitState", state: "stale" }],
            };
          }
          return { next: s, effects: [] };
        case "socketClosed":
          return reconnectFromSocketClosed(s, timings, random);
        default:
          return { next: s, effects: [] };
      }
    }

    case "stale": {
      switch (e.kind) {
        case "message":
          return {
            next: { ...s, state: "live", attempt: 0, lastEventMs: e.atMs },
            effects: [{ kind: "emitState", state: "live" }],
          };
        case "seqGap":
          return {
            next: { ...s, state: "resyncing" },
            effects: [
              { kind: "requestBackfill", sinceMs: s.lastEventMs },
              { kind: "emitState", state: "resyncing" },
            ],
          };
        case "silenceCheck":
          if (s.lastEventMs !== null && e.nowMs - s.lastEventMs >= timings.deadMs) {
            return reconnectFromDeadSilence(s, timings, random);
          }
          return { next: s, effects: [] };
        case "socketClosed":
          return reconnectFromSocketClosed(s, timings, random);
        default:
          return { next: s, effects: [] };
      }
    }

    case "reconnecting": {
      if (e.kind === "retryTimer") {
        return {
          next: { ...s, state: "connecting" },
          effects: [
            { kind: "openSocket" },
            { kind: "emitState", state: "connecting" },
          ],
        };
      }
      return { next: s, effects: [] };
    }
  }
};
