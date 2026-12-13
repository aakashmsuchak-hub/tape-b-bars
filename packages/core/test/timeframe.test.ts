import { describe, expect, it } from "vitest";
import { alignTime, bucketEnd, bucketsBetween, formatTimeframe, parseTimeframe, stepTime } from "../src/index.js";

const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s) / 1000;

describe("timeframe", () => {
  it("parses and formats", () => {
    expect(parseTimeframe("5m")).toEqual({ n: 5, unit: "m" });
    expect(formatTimeframe(parseTimeframe("1M"))).toBe("1M");
    for (const bad of ["", "0m", "5x", "m5", "1.5h", "10000s"]) expect(() => parseTimeframe(bad)).toThrow(RangeError);
  });

  it("aligns fixed-width buckets, including before 1970", () => {
    const tf = parseTimeframe("5m");
    expect(alignTime(utc(2026, 12, 13, 8, 37, 12), tf)).toBe(utc(2026, 12, 13, 8, 35));
    expect(alignTime(-1, parseTimeframe("1m"))).toBe(-60);
  });

  it("supports session-anchored intraday buckets (1h bars from 14:30 UTC)", () => {
    const tf = parseTimeframe("1h");
    const anchor = utc(2026, 12, 11, 14, 30);
    expect(alignTime(utc(2026, 12, 11, 15, 10), tf, anchor)).toBe(utc(2026, 12, 11, 14, 30));
    expect(alignTime(utc(2026, 12, 11, 15, 30), tf, anchor)).toBe(utc(2026, 12, 11, 15, 30));
  });

  it("aligns weeks to Monday 00:00 UTC", () => {
    const tf = parseTimeframe("1w");
    // 2026-12-13 is a Sunday; its week opened Monday 2026-12-07.
    expect(alignTime(utc(2026, 12, 13, 23, 59), tf)).toBe(utc(2026, 12, 7));
    expect(alignTime(utc(2026, 12, 14), tf)).toBe(utc(2026, 12, 14));
  });

  it("aligns and steps calendar months, including quarters and year boundaries", () => {
    const m = parseTimeframe("1M");
    expect(alignTime(utc(2026, 12, 13, 8), m)).toBe(utc(2026, 12, 1));
    expect(stepTime(utc(2026, 12, 1), m, 1)).toBe(utc(2027, 1, 1));
    expect(stepTime(utc(2026, 3, 1), m, -3)).toBe(utc(2025, 12, 1));
    const q = parseTimeframe("3M");
    expect(alignTime(utc(2026, 8, 20), q)).toBe(utc(2026, 7, 1));
    expect(bucketEnd(utc(2026, 10, 1), q)).toBe(utc(2027, 1, 1));
    expect(bucketsBetween(utc(2026, 1, 1), utc(2026, 12, 1), m)).toBe(11);
  });

  it("steps are inverse to bucketsBetween for fixed widths", () => {
    const tf = parseTimeframe("15m");
    const a = alignTime(utc(2026, 12, 13, 1, 7), tf);
    expect(bucketsBetween(a, stepTime(a, tf, 37), tf)).toBe(37);
  });
});
