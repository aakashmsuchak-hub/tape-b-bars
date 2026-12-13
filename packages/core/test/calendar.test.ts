import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bucketEnd, parseTimeframe, type Timeframe, type TimeZoneResolver } from "../src/index.js";
import {
  Calendar24x5,
  Calendar24x7,
  CalendarUsEquity,
  createSlotCalendar,
  daysFromCivil,
  decomposeInZone,
  decomposeUtc,
} from "../src/time/calendar.js";

const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s) / 1000;

/**
 * Deterministic mock TimeZoneResolver for America/New_York covering 2025–2027
 * (explicitly exercises 2026-03-08 07:00 UTC spring-forward and 2026-11-01 06:00 UTC fall-back).
 */
const mockNewYorkResolver: TimeZoneResolver = {
  offsetSeconds(tz: string, tSec: number): number {
    if (tz === "UTC" || tz === "Etc/UTC") return 0;
    if (tz !== "America/New_York") throw new Error(`Unexpected tz: ${tz}`);
    const spans: readonly [number, number][] = [
      [utc(2025, 3, 9, 7, 0, 0), utc(2025, 11, 2, 6, 0, 0)],
      [utc(2026, 3, 8, 7, 0, 0), utc(2026, 11, 1, 6, 0, 0)],
      [utc(2027, 3, 14, 7, 0, 0), utc(2027, 11, 7, 6, 0, 0)],
    ];
    for (const [start, end] of spans) {
      if (tSec >= start && tSec < end) return -14_400; // EDT (UTC-4)
    }
    return -18_000; // EST (UTC-5)
  },
};

type CalendarCheck =
  | { op: "slotOf"; t: number; expect: number }
  | { op: "timeOf"; slot: number; expect: number }
  | { op: "slotAtOrAfter"; tSec: number; expect: number }
  | { op: "isSessionBreak"; slot: number; expect: boolean };

interface CalendarFixture {
  name: string;
  cases: { session: string; timeframe: string; checks: CalendarCheck[] }[];
}

const FIXTURE_PATH = new URL("../../../fixtures/conformance/calendars/24x7.json", import.meta.url).pathname;

describe("calendars conformance & unit tests", () => {
  it("passes fixtures/conformance/calendars/24x7.json", () => {
    const fx = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as CalendarFixture;
    for (const c of fx.cases) {
      const cal = createSlotCalendar(c.session, parseTimeframe(c.timeframe));
      expect(cal.id).toBe(c.session);
      for (const chk of c.checks) {
        switch (chk.op) {
          case "slotOf": {
            const actual = cal.slotOf(chk.t);
            expect(Object.is(actual, -0)).toBe(false);
            expect(actual).toBe(chk.expect);
            break;
          }
          case "timeOf": {
            const actual = cal.timeOf(chk.slot);
            expect(Object.is(actual, -0)).toBe(false);
            expect(actual).toBe(chk.expect);
            break;
          }
          case "slotAtOrAfter":
            expect(cal.slotAtOrAfter(chk.tSec)).toBe(chk.expect);
            break;
          case "isSessionBreak":
            expect(cal.isSessionBreak(chk.slot)).toBe(chk.expect);
            break;
        }
      }
    }
  });

  it("Calendar24x7: timeOf(slotOf(t)) === t and slotOf(timeOf(k)) === k for all units", () => {
    const tfs: Timeframe[] = [
      parseTimeframe("1s"),
      parseTimeframe("5s"),
      parseTimeframe("1m"),
      parseTimeframe("5m"),
      parseTimeframe("1h"),
      parseTimeframe("4h"),
      parseTimeframe("1d"),
      parseTimeframe("3d"),
      parseTimeframe("1w"),
      parseTimeframe("2w"),
      parseTimeframe("1M"),
      parseTimeframe("3M"),
      parseTimeframe("7M"),
    ];
    fc.assert(
      fc.property(
        fc.constantFrom(...tfs),
        fc.integer({ min: -10_000, max: 10_000 }),
        (tf, rawK) => {
          const k = (tf.unit === "M" ? Math.trunc(rawK / 15) : rawK) || 0;
          const cal = new Calendar24x7(tf);
          const t = cal.timeOf(k);
          expect(Object.is(t, -0)).toBe(false);
          const s = cal.slotOf(t);
          expect(Object.is(s, -0)).toBe(false);
          expect(s).toBe(k);
          expect(cal.timeOf(s)).toBe(t);
          expect(cal.isSessionBreak(k)).toBe(false);
          const mid = t + Math.floor((bucketEnd(t, tf) - t) / 2);
          expect(cal.slotAtOrAfter(mid)).toBe(k);
        },
      ),
      { numRuns: 400 },
    );
  });

  it("Calendar24x5 compresses Fri 22:00..Sun 22:00 UTC and marks session breaks", () => {
    const cal1m = createSlotCalendar("24x5", parseTimeframe("1m"));
    expect(cal1m.id).toBe("24x5");

    // 2026-12-11 is Friday. 21:59 UTC is the last 1m bar of the forex week.
    const friLast = utc(2026, 12, 11, 21, 59);
    const sunOpen = utc(2026, 12, 13, 22, 0);
    const kFriLast = cal1m.slotOf(friLast);
    expect(cal1m.timeOf(kFriLast)).toBe(friLast);
    expect(cal1m.isSessionBreak(kFriLast)).toBe(true);
    expect(cal1m.isSessionBreak(kFriLast - 1)).toBe(false);
    expect(cal1m.timeOf(kFriLast + 1)).toBe(sunOpen);
    expect(cal1m.slotOf(sunOpen)).toBe(kFriLast + 1);

    // Saturday and Sunday morning map via slotAtOrAfter to Sunday 22:00 UTC open
    expect(cal1m.slotAtOrAfter(utc(2026, 12, 12, 12, 0))).toBe(kFriLast + 1);
    expect(cal1m.slotAtOrAfter(utc(2026, 12, 13, 21, 59))).toBe(kFriLast + 1);

    // 4h and 1d invertibility
    for (const tfText of ["1m", "15m", "1h", "4h", "1d", "1w", "1M"]) {
      const cal = new Calendar24x5(parseTimeframe(tfText));
      for (let k = -50; k <= 200; k++) {
        const t = cal.timeOf(k);
        expect(cal.slotOf(t)).toBe(k);
        expect(cal.timeOf(cal.slotOf(t))).toBe(t);
      }
    }

    // 1d skips Sat/Sun
    const cal1d = new Calendar24x5(parseTimeframe("1d"));
    const kFri1d = cal1d.slotOf(utc(2026, 12, 11));
    expect(cal1d.isSessionBreak(kFri1d)).toBe(true);
    expect(cal1d.timeOf(kFri1d + 1)).toBe(utc(2026, 12, 14));
  });

  it("CalendarUsEquity handles 2026-03-08 & 2026-11-01 DST transitions and injected holidays", () => {
    const holidays = ["2026-01-01", "2026-11-26", "2026-12-25"];
    const cal1m = createSlotCalendar("us-equity", parseTimeframe("1m"), {
      timeZoneResolver: mockNewYorkResolver,
      holidays,
    }) as CalendarUsEquity;
    expect(cal1m.id).toBe("us-equity");

    // 2026-03-06 (Fri, EST = UTC-5): 09:30 ET = 14:30 UTC, 15:59 ET = 20:59 UTC
    const friOpenSpring = utc(2026, 3, 6, 14, 30);
    const friCloseSpring = utc(2026, 3, 6, 20, 59);
    const kFriSpring = cal1m.slotOf(friCloseSpring);
    expect(cal1m.slotOf(friOpenSpring)).toBe(kFriSpring - 389);
    expect(cal1m.isSessionBreak(kFriSpring)).toBe(true);
    expect(cal1m.isSessionBreak(kFriSpring - 1)).toBe(false);

    // 2026-03-08 (Sun) is DST spring-forward -> Monday 2026-03-09 (EDT = UTC-4) opens 13:30 UTC!
    const monOpenSpring = utc(2026, 3, 9, 13, 30);
    expect(cal1m.timeOf(kFriSpring + 1)).toBe(monOpenSpring);
    expect(cal1m.slotAtOrAfter(utc(2026, 3, 8, 12, 0))).toBe(kFriSpring + 1);

    // 2026-10-30 (Fri, EDT = UTC-4): 15:59 ET = 19:59 UTC
    const friCloseFall = utc(2026, 10, 30, 19, 59);
    const kFriFall = cal1m.slotOf(friCloseFall);
    expect(cal1m.isSessionBreak(kFriFall)).toBe(true);

    // 2026-11-01 (Sun) is DST fall-back -> Monday 2026-11-02 (EST = UTC-5) opens 14:30 UTC!
    const monOpenFall = utc(2026, 11, 2, 14, 30);
    expect(cal1m.timeOf(kFriFall + 1)).toBe(monOpenFall);
    expect(cal1m.slotAtOrAfter(utc(2026, 11, 1, 12, 0))).toBe(kFriFall + 1);

    // Holiday compression: Christmas 2026-12-25 (Fri) skipped -> Thu 2026-12-24 close jumps to Mon 2026-12-28 open
    const thuCloseXmas = utc(2026, 12, 24, 20, 59);
    const kThuXmas = cal1m.slotOf(thuCloseXmas);
    expect(cal1m.isSessionBreak(kThuXmas)).toBe(true);
    expect(cal1m.timeOf(kThuXmas + 1)).toBe(utc(2026, 12, 28, 14, 30));

    // Daily us-equity bars keyed at 00:00 UTC skip weekends and holidays
    const cal1d = createSlotCalendar("us-equity", parseTimeframe("1d"), {
      timeZoneResolver: mockNewYorkResolver,
      holidays,
    });
    const kDec24 = cal1d.slotOf(utc(2026, 12, 24));
    expect(cal1d.timeOf(kDec24)).toBe(utc(2026, 12, 24));
    expect(cal1d.isSessionBreak(kDec24)).toBe(true);
    expect(cal1d.timeOf(kDec24 + 1)).toBe(utc(2026, 12, 28));
    expect(cal1d.slotAtOrAfter(utc(2026, 12, 25, 15, 0))).toBe(kDec24 + 1);

    // Fallback without explicit TimeZoneResolver matches mockNewYorkResolver across 2025–2026
    const calExplicit = createSlotCalendar("us-equity", parseTimeframe("1h"), {
      timeZoneResolver: mockNewYorkResolver,
      holidays,
    });
    const calFallback = createSlotCalendar("us-equity", parseTimeframe("1h"), { holidays });
    const startK = calExplicit.slotAtOrAfter(utc(2025, 1, 2, 14, 30));
    for (let k = startK; k < startK + 3500; k++) {
      const t = calExplicit.timeOf(k);
      expect(calFallback.timeOf(k)).toBe(t);
      expect(calFallback.slotOf(t)).toBe(k);
    }
  });

  it("pure Gregorian date decomposition matches JS UTC Date and TimeZoneResolver across DST", () => {
    fc.assert(
      fc.property(fc.integer({ min: -2_208_988_800, max: 4_102_444_800 }), (tSec) => {
        const d = new Date(tSec * 1000);
        const dt = decomposeUtc(tSec);
        expect(dt).toEqual({
          year: d.getUTCFullYear(),
          month: d.getUTCMonth() + 1,
          day: d.getUTCDate(),
          hour: d.getUTCHours(),
          minute: d.getUTCMinutes(),
          second: d.getUTCSeconds(),
          weekday: d.getUTCDay(),
        });
        expect(daysFromCivil(dt.year, dt.month, dt.day)).toBe(Math.floor(tSec / 86_400));
      }),
      { numRuns: 500 },
    );

    // Spring-forward 2026-03-08 06:59 UTC (01:59 EST) -> 07:00 UTC (03:00 EDT)
    expect(decomposeInZone(utc(2026, 3, 8, 6, 59, 0), "America/New_York", mockNewYorkResolver)).toMatchObject({
      year: 2026,
      month: 3,
      day: 8,
      hour: 1,
      minute: 59,
    });
    expect(decomposeInZone(utc(2026, 3, 8, 7, 0, 0), "America/New_York", mockNewYorkResolver)).toMatchObject({
      year: 2026,
      month: 3,
      day: 8,
      hour: 3,
      minute: 0,
    });

    // Fall-back 2026-11-01 05:30 UTC (01:30 EDT) -> 06:30 UTC (01:30 EST)
    expect(decomposeInZone(utc(2026, 11, 1, 5, 30, 0), "America/New_York", mockNewYorkResolver)).toMatchObject({
      year: 2026,
      month: 11,
      day: 1,
      hour: 1,
      minute: 30,
    });
    expect(decomposeInZone(utc(2026, 11, 1, 6, 30, 0), "America/New_York", mockNewYorkResolver)).toMatchObject({
      year: 2026,
      month: 11,
      day: 1,
      hour: 1,
      minute: 30,
    });
  });
});
