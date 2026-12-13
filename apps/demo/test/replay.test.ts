import { describe, expect, it, vi } from "vitest";
import { createHeadlessChart } from "@tape-b-bars/core";
import { buildReplayFixture, runReplayScenario } from "../src/replayScenario.js";

describe("Replay scenario convergence vs independent fixture oracle", () => {
  it("transitions missing -> backfilling -> repaired and converges to exact flags-inclusive oracle hash", () => {
    vi.useFakeTimers();
    try {
      const nowMs = 1_797_150_000_000;
      vi.setSystemTime(nowMs);
      // Stub minimal window setTimeout/clearTimeout for replayScenario.ts
      (globalThis as unknown as { window: typeof globalThis }).window = globalThis;

      const fx = buildReplayFixture(nowMs);
      const chart = createHeadlessChart({
        clock: { now: () => Date.now() },
        scheduler: {
          pending: 0,
          requestFrame: (cb) => {
            const id = setTimeout(() => cb(Date.now()), 0);
            return () => clearTimeout(id);
          },
          setTimer: (ms, cb) => {
            const id = setTimeout(cb, ms);
            return () => clearTimeout(id);
          },
        },
        text: { measure: (t, f) => t.length * f.size * 0.6 },
        timeZones: { offsetSeconds: () => 0 },
      });

      const verdicts: { verdict: string; detail: string }[] = [];
      const phases: string[] = [];
      const ctrl = runReplayScenario(
        chart,
        {
          onPhase: (text) => phases.push(text),
          onDigest: (verdict, detail) => verdicts.push({ verdict, detail }),
        },
        nowMs,
      );

      ctrl.start(8000);
      expect(verdicts[0]?.verdict).toBe("diverged");

      vi.advanceTimersByTime(1000);
      expect(phases.some((p) => p.includes("Checking the missing minute"))).toBe(true);

      vi.advanceTimersByTime(8000);
      expect(verdicts[verdicts.length - 1]?.verdict).toBe("repaired");
      expect(verdicts[verdicts.length - 1]?.detail).toContain(fx.oracleTailDigest.hash);

      ctrl.stop();
      chart.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
