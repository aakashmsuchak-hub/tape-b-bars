/**
 * Capabilities the core needs from its environment, injected by the host
 * (ADR 0006). Core never touches globals: no window, no setTimeout, no
 * requestAnimationFrame, no Date.now(). Two reasons:
 *   1. Portability: a Flutter host implements these four interfaces.
 *   2. Provable cleanup: every timer and frame callback goes through a
 *      Scheduler the host can count, so tests assert zero live handles after
 *      destroy().
 */
import type { TimeZoneResolver } from "./scale/contracts.js";
import type { TextMeasurer } from "./scene/displayList.js";

export interface Clock {
  /** Unix ms. Tests inject a manual clock. */
  now(): number;
}

/** Cancels whatever was scheduled. Idempotent. */
export type Cancel = () => void;

export interface Scheduler {
  /** Run once before the next paint (rAF on web, SchedulerBinding on Flutter). */
  requestFrame(cb: (frameTimeMs: number) => void): Cancel;
  /** One-shot timer. */
  setTimer(ms: number, cb: () => void): Cancel;
  /** Number of callbacks scheduled and not yet run or cancelled. Must be 0 after destroy(). */
  readonly pending: number;
}

export interface Host {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly text: TextMeasurer;
  readonly timeZones: TimeZoneResolver;
}
