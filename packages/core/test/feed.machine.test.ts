import { describe, expect, it } from "vitest";
import { computeBackoffDelay, feedTransition, initialFeedMachineState } from "../src/feed/machine.js";
import { DEFAULT_FEED_TIMINGS, type FeedEvent, type FeedMachineState, type FeedTimings } from "../src/feed/session.js";
import type { FeedState } from "../src/types.js";

const ALL_STATES: readonly FeedState[] = [
  "idle",
  "connecting",
  "resyncing",
  "live",
  "stale",
  "reconnecting",
  "closed",
];

const SAMPLE_EVENTS: readonly FeedEvent[] = [
  { kind: "connect" },
  { kind: "socketOpen" },
  { kind: "hello", epoch: "ep-1" },
  { kind: "message", atMs: 10_000 },
  { kind: "seqGap", sym: "BTC/USD", expected: 4, got: 7 },
  { kind: "backfillDone" },
  { kind: "backfillFailed", error: "500" },
  { kind: "silenceCheck", nowMs: 15_000 },
  { kind: "socketClosed", code: 1006 },
  { kind: "retryTimer" },
  { kind: "close" },
];

const state = (
  st: FeedState,
  overrides: Partial<Omit<FeedMachineState, "state">> = {},
): FeedMachineState => ({
  state: st,
  epoch: overrides.epoch !== undefined ? overrides.epoch : null,
  attempt: overrides.attempt ?? 0,
  lastEventMs: overrides.lastEventMs !== undefined ? overrides.lastEventMs : null,
});

describe("feed state machine", () => {
  it("starts in idle with zeroed counters", () => {
    expect(initialFeedMachineState()).toEqual({
      state: "idle",
      epoch: null,
      attempt: 0,
      lastEventMs: null,
    });
  });

  describe("full-jitter exponential backoff", () => {
    it("scales exponentially, caps at backoffMaxMs, and applies full jitter", () => {
      const timings: FeedTimings = {
        staleMs: 30_000,
        deadMs: 60_000,
        backoffBaseMs: 500,
        backoffMaxMs: 30_000,
      };
      expect(computeBackoffDelay(0, timings, () => 1)).toBe(500);
      expect(computeBackoffDelay(1, timings, () => 1)).toBe(1_000);
      expect(computeBackoffDelay(2, timings, () => 1)).toBe(2_000);
      expect(computeBackoffDelay(5, timings, () => 1)).toBe(16_000);
      expect(computeBackoffDelay(6, timings, () => 1)).toBe(30_000);
      expect(computeBackoffDelay(2_000, timings, () => 1)).toBe(30_000);
      expect(computeBackoffDelay(3, timings, () => 0)).toBe(0);
      expect(computeBackoffDelay(3, timings, () => 0.5)).toBe(2_000);
      expect(computeBackoffDelay(3, timings, () => -5)).toBe(0);
      expect(computeBackoffDelay(3, timings, () => 5)).toBe(4_000);
      expect(computeBackoffDelay(3, timings, () => Number.NaN)).toBe(0);
      expect(computeBackoffDelay(10, { ...timings, backoffBaseMs: 0 }, () => 1)).toBe(0);
    });

    it("increments attempt on failures and resets on reaching live", () => {
      const rand = () => 1;
      let s = initialFeedMachineState();
      s = feedTransition(s, { kind: "connect" }, DEFAULT_FEED_TIMINGS, rand).next;

      // First failure in connecting -> attempt 1, delay = 500
      let res = feedTransition(s, { kind: "socketClosed", code: 1006 }, DEFAULT_FEED_TIMINGS, rand);
      expect(res.next.state).toBe("reconnecting");
      expect(res.next.attempt).toBe(1);
      expect(res.effects).toContainEqual({ kind: "scheduleRetry", delayMs: 500 });

      // Retry -> connecting -> second failure -> attempt 2, delay = 1000
      s = feedTransition(res.next, { kind: "retryTimer" }, DEFAULT_FEED_TIMINGS, rand).next;
      res = feedTransition(s, { kind: "socketClosed", code: 1006 }, DEFAULT_FEED_TIMINGS, rand);
      expect(res.next.attempt).toBe(2);
      expect(res.effects).toContainEqual({ kind: "scheduleRetry", delayMs: 1_000 });

      // Reconnect succeeds -> backfillFailed increments attempt -> backfillDone resets to 0
      s = feedTransition(res.next, { kind: "retryTimer" }, DEFAULT_FEED_TIMINGS, rand).next;
      s = feedTransition(s, { kind: "hello", epoch: "e1" }, DEFAULT_FEED_TIMINGS, rand).next;
      expect(s.attempt).toBe(2);

      res = feedTransition(s, { kind: "backfillFailed", error: "err" }, DEFAULT_FEED_TIMINGS, rand);
      expect(res.next.state).toBe("resyncing");
      expect(res.next.attempt).toBe(3);
      expect(res.effects).toEqual([{ kind: "scheduleRetry", delayMs: 2_000 }]);

      res = feedTransition(res.next, { kind: "backfillDone" }, DEFAULT_FEED_TIMINGS, rand);
      expect(res.next.state).toBe("live");
      expect(res.next.attempt).toBe(0);
    });

    it("resets attempt when stale recovers via message", () => {
      const s = state("stale", { epoch: "e1", attempt: 4, lastEventMs: 1_000 });
      const res = feedTransition(s, { kind: "message", atMs: 35_000 }, DEFAULT_FEED_TIMINGS, () => 0.5);
      expect(res.next).toEqual({ state: "live", epoch: "e1", attempt: 0, lastEventMs: 35_000 });
      expect(res.effects).toEqual([{ kind: "emitState", state: "live" }]);
    });
  });

  describe("epoch handling and resume expectations", () => {
    it("requests resume=false on initial hello, resume=true on same epoch, resume=false on new epoch", () => {
      const s0 = state("connecting");
      const r1 = feedTransition(s0, { kind: "hello", epoch: "ep-1" }, DEFAULT_FEED_TIMINGS, () => 0.5);
      expect(r1.next).toEqual({ state: "resyncing", epoch: "ep-1", attempt: 0, lastEventMs: null });
      expect(r1.effects).toEqual([
        { kind: "sendSubscribe", resume: false },
        { kind: "requestBackfill", sinceMs: null },
        { kind: "emitState", state: "resyncing" },
      ]);

      // Same epoch reconnect preserves resume=true and passes lastEventMs
      const sSame = state("connecting", { epoch: "ep-1", attempt: 1, lastEventMs: 12_345 });
      const r2 = feedTransition(sSame, { kind: "hello", epoch: "ep-1" }, DEFAULT_FEED_TIMINGS, () => 0.5);
      expect(r2.next).toEqual({ state: "resyncing", epoch: "ep-1", attempt: 1, lastEventMs: 12_345 });
      expect(r2.effects).toEqual([
        { kind: "sendSubscribe", resume: true },
        { kind: "requestBackfill", sinceMs: 12_345 },
        { kind: "emitState", state: "resyncing" },
      ]);

      // New epoch (relay restart) clears resume expectation
      const r3 = feedTransition(sSame, { kind: "hello", epoch: "ep-2" }, DEFAULT_FEED_TIMINGS, () => 0.5);
      expect(r3.next).toEqual({ state: "resyncing", epoch: "ep-2", attempt: 1, lastEventMs: 12_345 });
      expect(r3.effects).toEqual([
        { kind: "sendSubscribe", resume: false },
        { kind: "requestBackfill", sinceMs: 12_345 },
        { kind: "emitState", state: "resyncing" },
      ]);
    });
  });

  describe("seqGap without dropping socket", () => {
    it("transitions live and stale to resyncing with requestBackfill and without closeSocket", () => {
      for (const st of ["live", "stale"] as const) {
        const s = state(st, { epoch: "e1", attempt: 2, lastEventMs: 50_000 });
        const res = feedTransition(
          s,
          { kind: "seqGap", sym: "BTC/USD", expected: 10, got: 14 },
          DEFAULT_FEED_TIMINGS,
          () => 1,
        );
        expect(res.next).toEqual({ state: "resyncing", epoch: "e1", attempt: 2, lastEventMs: 50_000 });
        expect(res.effects).toEqual([
          { kind: "requestBackfill", sinceMs: 50_000 },
          { kind: "emitState", state: "resyncing" },
        ]);
        expect(res.effects.some((ef) => ef.kind === "closeSocket")).toBe(false);
      }
    });
  });

  describe("exhaustive (state, event) transition table", () => {
    const randOne = () => 1;

    const expectedTransition = (st: FeedState, ev: FeedEvent): { nextState: FeedState; effectKinds: string[] } => {
      if (st === "closed") return { nextState: "closed", effectKinds: [] };
      if (ev.kind === "close") {
        return { nextState: "closed", effectKinds: ["cancelTimers", "closeSocket", "emitState"] };
      }

      switch (st) {
        case "idle":
          return ev.kind === "connect"
            ? { nextState: "connecting", effectKinds: ["openSocket", "emitState"] }
            : { nextState: "idle", effectKinds: [] };
        case "connecting":
          if (ev.kind === "hello") {
            return { nextState: "resyncing", effectKinds: ["sendSubscribe", "requestBackfill", "emitState"] };
          }
          if (ev.kind === "socketClosed") {
            return { nextState: "reconnecting", effectKinds: ["cancelTimers", "scheduleRetry", "emitState"] };
          }
          return { nextState: "connecting", effectKinds: [] };
        case "resyncing":
          if (ev.kind === "backfillDone") return { nextState: "live", effectKinds: ["emitState"] };
          if (ev.kind === "backfillFailed") return { nextState: "resyncing", effectKinds: ["scheduleRetry"] };
          if (ev.kind === "retryTimer") return { nextState: "resyncing", effectKinds: ["requestBackfill"] };
          if (ev.kind === "socketClosed") {
            return { nextState: "reconnecting", effectKinds: ["cancelTimers", "scheduleRetry", "emitState"] };
          }
          return { nextState: "resyncing", effectKinds: [] };
        case "live":
          if (ev.kind === "seqGap") return { nextState: "resyncing", effectKinds: ["requestBackfill", "emitState"] };
          if (ev.kind === "socketClosed") {
            return { nextState: "reconnecting", effectKinds: ["cancelTimers", "scheduleRetry", "emitState"] };
          }
          return { nextState: "live", effectKinds: [] };
        case "stale":
          if (ev.kind === "message") return { nextState: "live", effectKinds: ["emitState"] };
          if (ev.kind === "seqGap") return { nextState: "resyncing", effectKinds: ["requestBackfill", "emitState"] };
          if (ev.kind === "socketClosed") {
            return { nextState: "reconnecting", effectKinds: ["cancelTimers", "scheduleRetry", "emitState"] };
          }
          return { nextState: "stale", effectKinds: [] };
        case "reconnecting":
          if (ev.kind === "retryTimer") return { nextState: "connecting", effectKinds: ["openSocket", "emitState"] };
          return { nextState: "reconnecting", effectKinds: [] };
      }
    };

    const cases: Array<readonly [FeedState, FeedEvent]> = ALL_STATES.flatMap((st) =>
      SAMPLE_EVENTS.map((ev) => [st, ev] as const),
    );

    it.each(cases)("state=%s + event=%o", (st, ev) => {
      const base = state(st, {
        epoch: st === "idle" ? null : "ep-1",
        attempt: 1,
        lastEventMs: st === "idle" ? null : 10_000,
      });
      const res = feedTransition(base, ev, DEFAULT_FEED_TIMINGS, randOne);
      const exp = expectedTransition(st, ev);
      expect(res.next.state).toBe(exp.nextState);
      expect(res.effects.map((ef) => ef.kind)).toEqual(exp.effectKinds);
      if (exp.effectKinds.length === 0 && ev.kind !== "message") {
        expect(res.next).toEqual(base);
      }
    });
  });

  describe("silenceCheck thresholds", () => {
    it("transitions live -> stale at staleMs and live/stale -> reconnecting at deadMs", () => {
      const timings = DEFAULT_FEED_TIMINGS;
      const live0 = state("live", { epoch: "e1", attempt: 0, lastEventMs: 10_000 });

      // Before staleMs -> no-op
      const rBefore = feedTransition(live0, { kind: "silenceCheck", nowMs: 39_999 }, timings, () => 1);
      expect(rBefore.next).toEqual(live0);
      expect(rBefore.effects).toEqual([]);

      // Exactly staleMs -> stale
      const rStale = feedTransition(live0, { kind: "silenceCheck", nowMs: 40_000 }, timings, () => 1);
      expect(rStale.next.state).toBe("stale");
      expect(rStale.effects).toEqual([{ kind: "emitState", state: "stale" }]);

      // Stale before deadMs -> no-op
      const rStaleWait = feedTransition(rStale.next, { kind: "silenceCheck", nowMs: 69_999 }, timings, () => 1);
      expect(rStaleWait.next).toEqual(rStale.next);
      expect(rStaleWait.effects).toEqual([]);

      // Stale at deadMs -> reconnecting (closes socket!)
      const rDeadFromStale = feedTransition(rStale.next, { kind: "silenceCheck", nowMs: 70_000 }, timings, () => 1);
      expect(rDeadFromStale.next).toEqual({ state: "reconnecting", epoch: "e1", attempt: 1, lastEventMs: 10_000 });
      expect(rDeadFromStale.effects).toEqual([
        { kind: "cancelTimers" },
        { kind: "closeSocket" },
        { kind: "scheduleRetry", delayMs: 500 },
        { kind: "emitState", state: "reconnecting" },
      ]);

      // Live straight past deadMs -> reconnecting
      const rDeadFromLive = feedTransition(live0, { kind: "silenceCheck", nowMs: 70_000 }, timings, () => 1);
      expect(rDeadFromLive.next.state).toBe("reconnecting");
      expect(rDeadFromLive.effects).toEqual([
        { kind: "cancelTimers" },
        { kind: "closeSocket" },
        { kind: "scheduleRetry", delayMs: 500 },
        { kind: "emitState", state: "reconnecting" },
      ]);

      // Null lastEventMs -> no-op
      const rNull = feedTransition(state("live", { lastEventMs: null }), { kind: "silenceCheck", nowMs: 999_999 }, timings, () => 1);
      expect(rNull.effects).toEqual([]);
    });
  });

  describe("terminal close", () => {
    it("closes from every non-closed state and ignores all subsequent events", () => {
      for (const st of ALL_STATES) {
        const s = state(st, { epoch: "ep-1", attempt: 2, lastEventMs: 5_000 });
        const closedRes = feedTransition(s, { kind: "close" }, DEFAULT_FEED_TIMINGS, () => 0.5);
        expect(closedRes.next.state).toBe("closed");
        if (st === "closed") {
          expect(closedRes.effects).toEqual([]);
        } else {
          expect(closedRes.effects).toEqual([
            { kind: "cancelTimers" },
            { kind: "closeSocket" },
            { kind: "emitState", state: "closed" },
          ]);
        }

        for (const ev of SAMPLE_EVENTS) {
          const after = feedTransition(closedRes.next, ev, DEFAULT_FEED_TIMINGS, () => 0.5);
          expect(after.next).toBe(closedRes.next);
          expect(after.effects).toEqual([]);
        }
      }
    });
  });
});
