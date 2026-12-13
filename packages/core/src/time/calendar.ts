/**
 * Session calendars (WS2): map bucket-open Unix-seconds timestamps to integer
 * axis slots and back (ADR 0002).
 *
 * Also provides pure proleptic Gregorian UTC/timezone date decomposition
 * without `Intl` or `Date` platform dependencies (ADR 0006).
 */
import type { SlotCalendar, TimeZoneResolver } from "../scale/contracts.js";
import { alignTime, bucketsBetween, stepTime, type Timeframe } from "./timeframe.js";

const DAY_SEC = 86_400;
const WEEK_SEC = 7 * DAY_SEC;
/** 1969-12-27 00:00:00 UTC was a Saturday (-5 days from Unix epoch 1970-01-01 Thu). */
const SAT_DAY_OFFSET = -5;
const SAT_EPOCH_SEC = SAT_DAY_OFFSET * DAY_SEC;
/** Forex 24x5 opens Sun 22:00 UTC (1d + 22h = 165,600 s after Sat 00:00) and closes Fri 22:00 UTC (597,600 s). */
const FX_OPEN_IN_WEEK = 165_600;
const FX_CLOSE_IN_WEEK = 597_600;
const FX_ACTIVE_WEEK_SEC = FX_CLOSE_IN_WEEK - FX_OPEN_IN_WEEK; // 5 * 86_400 = 432_000
/** US Equity regular session: 09:30 to 16:00 America/New_York (6.5 hours = 23,400 s). */
const EQUITY_OPEN_SEC_OF_DAY = 9 * 3600 + 30 * 60;
const EQUITY_CLOSE_SEC_OF_DAY = 16 * 3600;
const EQUITY_SESSION_SEC = EQUITY_CLOSE_SEC_OF_DAY - EQUITY_OPEN_SEC_OF_DAY;

const UNIT_SECONDS: Record<"s" | "m" | "h" | "d" | "w", number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: DAY_SEC,
  w: WEEK_SEC,
};

export interface CalendarDateTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  /** 0 = Sunday .. 6 = Saturday. */
  readonly weekday: number;
}

/** Normalize -0 to +0 so strict equality (Object.is) holds in tests. */
function cleanZero(n: number): number {
  return n === 0 ? 0 : n;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

/**
 * Days since 1970-01-01 for a proleptic Gregorian calendar date `(year, month 1..12, day 1..31)`.
 * Howard Hinnant's `days_from_civil` algorithm; pure integer arithmetic.
 */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor((y >= 0 ? y : y - 399) / 400);
  const yoe = y - era * 400;
  const mAdj = month + (month > 2 ? -3 : 9);
  const doy = Math.floor((153 * mAdj + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return cleanZero(era * 146_097 + doe - 719_468);
}

/**
 * Decompose Unix seconds `tSec` into proleptic Gregorian UTC date-time components.
 * Howard Hinnant's `civil_from_days` algorithm; pure integer arithmetic.
 */
export function decomposeUtc(tSec: number): CalendarDateTime {
  const t = Math.floor(tSec);
  const dayIndex = Math.floor(t / DAY_SEC);
  const daySeconds = t - dayIndex * DAY_SEC;
  const z = dayIndex + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  const hour = Math.floor(daySeconds / 3600);
  const minute = Math.floor((daySeconds % 3600) / 60);
  const second = daySeconds % 60;
  const weekday = (((dayIndex + 4) % 7) + 7) % 7;
  return {
    year: cleanZero(year),
    month,
    day,
    hour,
    minute,
    second,
    weekday,
  };
}

/** Decompose Unix seconds `tSec` in `timeZone` using the injected `TimeZoneResolver`. */
export function decomposeInZone(tSec: number, timeZone: string, resolver: TimeZoneResolver): CalendarDateTime {
  const offset = resolver.offsetSeconds(timeZone, tSec);
  return decomposeUtc(Math.floor(tSec + offset));
}

/**
 * Deterministic fallback offset for `America/New_York` (US 2007+ DST rules:
 * 2nd Sunday of March 02:00 EST -> EDT; 1st Sunday of November 02:00 EDT -> EST).
 */
export function usEasternOffsetSeconds(tSec: number): number {
  const { year } = decomposeUtc(tSec);
  const mar1 = daysFromCivil(year, 3, 1);
  const mar1Dow = (((mar1 + 4) % 7) + 7) % 7;
  const secondSunMar = 8 + ((7 - mar1Dow) % 7);
  const springForwardUtc = daysFromCivil(year, 3, secondSunMar) * DAY_SEC + 7 * 3600;

  const nov1 = daysFromCivil(year, 11, 1);
  const nov1Dow = (((nov1 + 4) % 7) + 7) % 7;
  const firstSunNov = 1 + ((7 - nov1Dow) % 7);
  const fallBackUtc = daysFromCivil(year, 11, firstSunNov) * DAY_SEC + 6 * 3600;

  return tSec >= springForwardUtc && tSec < fallBackUtc ? -14_400 : -18_000;
}

export const US_EASTERN_FALLBACK_RESOLVER: TimeZoneResolver = {
  offsetSeconds(tz: string, tSec: number): number {
    if (tz === "UTC" || tz === "Etc/UTC") return 0;
    return usEasternOffsetSeconds(tSec);
  },
};

/** 24x7 calendar (crypto): every bucket exists, no session breaks. */
export class Calendar24x7 implements SlotCalendar {
  readonly id = "24x7";
  readonly #tf: Timeframe;
  readonly #anchor: number;

  constructor(tf: Timeframe) {
    this.#tf = tf;
    this.#anchor = cleanZero(alignTime(0, tf));
  }

  slotOf(t: number): number {
    return cleanZero(bucketsBetween(this.#anchor, alignTime(t, this.#tf), this.#tf));
  }

  timeOf(k: number): number {
    return cleanZero(stepTime(this.#anchor, this.#tf, Math.trunc(k)));
  }

  slotAtOrAfter(tSec: number): number {
    return this.slotOf(alignTime(tSec, this.#tf));
  }

  isSessionBreak(_k: number): boolean {
    return false;
  }
}

function weekdayOfDayIndex(dayIndex: number): number {
  const w = Math.floor((dayIndex - SAT_DAY_OFFSET) / 7);
  const dow = dayIndex - (SAT_DAY_OFFSET + w * 7); // 0=Sat, 1=Sun, 2..6=Mon..Fri
  return w * 5 + Math.max(0, Math.min(5, dow - 2));
}

function dayIndexOfWeekday(wd: number): number {
  const w = Math.floor(wd / 5);
  const rem = wd - w * 5;
  return SAT_DAY_OFFSET + w * 7 + 2 + rem;
}

function isMonToFri(dayIndex: number): boolean {
  const dow = (((dayIndex - SAT_DAY_OFFSET) % 7) + 7) % 7;
  return dow >= 2;
}

/**
 * 24x5 forex calendar: active Sunday 22:00 UTC to Friday 22:00 UTC.
 * Daily bars (1d) map Mon..Fri 00:00 UTC; weekly and monthly bars map 1:1 with 24x7.
 */
export class Calendar24x5 implements SlotCalendar {
  readonly id = "24x5";
  readonly #tf: Timeframe;
  readonly #delegate24x7: Calendar24x7 | null = null;
  readonly #step: number = 0;
  readonly #closedFormDivisible: boolean = false;
  readonly #slotsPerCycle: number = 0;
  readonly #cycleSec: number = 0;
  readonly #cycleOpens: readonly number[] = [];
  readonly #cycleBreaks: readonly boolean[] = [];

  constructor(tf: Timeframe) {
    this.#tf = tf;
    if (tf.unit === "w" || tf.unit === "M") {
      this.#delegate24x7 = new Calendar24x7(tf);
      return;
    }

    if (tf.unit === "d") {
      this.#step = tf.n * DAY_SEC;
      if (tf.n === 1) return;
      // Cycle of tf.n weeks contains exactly 7 buckets of width tf.n * 86400, aligned to 0.
      this.#cycleSec = tf.n * WEEK_SEC;
      const opens: number[] = [];
      for (let i = 0; i < 7; i++) {
        const b = i * this.#step;
        let hasWeekday = false;
        for (let d = 0; d < tf.n; d++) {
          if (isMonToFri(Math.floor((b + d * DAY_SEC) / DAY_SEC))) {
            hasWeekday = true;
            break;
          }
        }
        if (hasWeekday) opens.push(b);
      }
      this.#cycleOpens = opens;
      this.#slotsPerCycle = opens.length;
      this.#cycleBreaks = opens.map((b, idx) => {
        const nextB = idx + 1 < opens.length ? opens[idx + 1]! : opens[0]! + this.#cycleSec;
        return nextB - (b + this.#step) > 0;
      });
      return;
    }

    const step = tf.n * UNIT_SECONDS[tf.unit];
    this.#step = step;

    if (7200 % step === 0) {
      this.#closedFormDivisible = true;
      this.#slotsPerCycle = FX_ACTIVE_WEEK_SEC / step;
      this.#cycleSec = WEEK_SEC;
      return;
    }

    const g = gcd(step, WEEK_SEC);
    const bucketsInCycle = WEEK_SEC / g;
    if (bucketsInCycle <= 4096) {
      const cycleSec = (step / g) * WEEK_SEC;
      const opens: number[] = [];
      for (let i = 0; i < bucketsInCycle; i++) {
        const b = i * step;
        const w0 = Math.floor((b - SAT_EPOCH_SEC) / WEEK_SEC);
        let active = false;
        for (let w = w0; w <= w0 + 1; w++) {
          const wStart = SAT_EPOCH_SEC + w * WEEK_SEC;
          if (b + step > wStart + FX_OPEN_IN_WEEK && b < wStart + FX_CLOSE_IN_WEEK) {
            active = true;
            break;
          }
        }
        if (active) opens.push(b);
      }
      if (opens.length > 0) {
        this.#cycleSec = cycleSec;
        this.#cycleOpens = opens;
        this.#slotsPerCycle = opens.length;
        this.#cycleBreaks = opens.map((b, idx) => {
          const nextB = idx + 1 < opens.length ? opens[idx + 1]! : opens[0]! + cycleSec;
          return nextB - (b + step) > 0;
        });
        return;
      }
    }

    this.#delegate24x7 = new Calendar24x7(tf);
  }

  slotOf(t: number): number {
    if (this.#delegate24x7) return this.#delegate24x7.slotOf(t);
    return this.slotAtOrAfter(alignTime(t, this.#tf));
  }

  timeOf(k: number): number {
    if (this.#delegate24x7) return this.#delegate24x7.timeOf(k);
    const slot = Math.trunc(k);

    if (this.#tf.unit === "d" && this.#tf.n === 1) {
      return cleanZero(dayIndexOfWeekday(slot) * DAY_SEC);
    }

    if (this.#closedFormDivisible) {
      const w = Math.floor(slot / this.#slotsPerCycle);
      const rem = slot - w * this.#slotsPerCycle;
      return cleanZero(SAT_EPOCH_SEC + w * WEEK_SEC + FX_OPEN_IN_WEEK + rem * this.#step);
    }

    const c = Math.floor(slot / this.#slotsPerCycle);
    const rem = slot - c * this.#slotsPerCycle;
    return cleanZero(c * this.#cycleSec + this.#cycleOpens[rem]!);
  }

  slotAtOrAfter(tSec: number): number {
    if (this.#delegate24x7) return this.#delegate24x7.slotAtOrAfter(tSec);

    if (this.#tf.unit === "d" && this.#tf.n === 1) {
      const dayIdx = Math.floor(tSec / DAY_SEC);
      const w = Math.floor((dayIdx - SAT_DAY_OFFSET) / 7);
      const dow = dayIdx - (SAT_DAY_OFFSET + w * 7);
      if (dow >= 2) return cleanZero(weekdayOfDayIndex(dayIdx));
      return cleanZero(w * 5);
    }

    if (this.#closedFormDivisible) {
      const w = Math.floor((tSec - SAT_EPOCH_SEC) / WEEK_SEC);
      const off = tSec - (SAT_EPOCH_SEC + w * WEEK_SEC);
      if (off < FX_OPEN_IN_WEEK) return cleanZero(w * this.#slotsPerCycle);
      if (off < FX_CLOSE_IN_WEEK) return cleanZero(w * this.#slotsPerCycle + Math.floor((off - FX_OPEN_IN_WEEK) / this.#step));
      return cleanZero((w + 1) * this.#slotsPerCycle);
    }

    const aligned = alignTime(tSec, this.#tf);
    const c = Math.floor(aligned / this.#cycleSec);
    const off = aligned - c * this.#cycleSec;
    const opens = this.#cycleOpens;
    let lo = 0;
    let hi = opens.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (opens[mid]! >= off) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (ans !== -1) return cleanZero(c * this.#slotsPerCycle + ans);
    return cleanZero((c + 1) * this.#slotsPerCycle);
  }

  isSessionBreak(k: number): boolean {
    if (this.#delegate24x7) return false;
    const slot = Math.trunc(k);

    if (this.#tf.unit === "d" && this.#tf.n === 1) {
      const rem = ((slot % 5) + 5) % 5;
      return rem === 4;
    }

    if (this.#closedFormDivisible) {
      const rem = ((slot % this.#slotsPerCycle) + this.#slotsPerCycle) % this.#slotsPerCycle;
      return rem === this.#slotsPerCycle - 1;
    }

    const rem = ((slot % this.#slotsPerCycle) + this.#slotsPerCycle) % this.#slotsPerCycle;
    return this.#cycleBreaks[rem] === true;
  }
}

export interface UsEquityCalendarOptions {
  readonly timeZoneResolver?: TimeZoneResolver;
  readonly timeZone?: string;
  /** Holiday dates in `YYYY-MM-DD` (exchange local date). */
  readonly holidays?: readonly string[];
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseHolidayWeekdays(holidays: readonly string[] | undefined): {
  daySet: Set<number>;
  sortedWeekdays: number[];
} {
  const daySet = new Set<number>();
  if (holidays) {
    for (const h of holidays) {
      const m = DATE_RE.exec(h);
      if (!m) continue;
      const dayIdx = daysFromCivil(Number(m[1]), Number(m[2]), Number(m[3]));
      if (isMonToFri(dayIdx)) daySet.add(dayIdx);
    }
  }
  const sortedWeekdays = [...daySet].map(weekdayOfDayIndex).sort((a, b) => a - b);
  return { daySet, sortedWeekdays };
}

/**
 * US equity regular trading session calendar: 09:30–16:00 `America/New_York`,
 * Monday–Friday excluding injected holidays.
 * Daily bars (1d) are keyed by session date at 00:00 UTC per `timeframe.ts`.
 */
export class CalendarUsEquity implements SlotCalendar {
  readonly id = "us-equity";
  readonly #tf: Timeframe;
  readonly #tz: string;
  readonly #resolver: TimeZoneResolver;
  readonly #holidayDays: Set<number>;
  readonly #holidayWeekdays: number[];
  readonly #delegate24x7: Calendar24x7 | null = null;
  readonly #step: number = 0;
  readonly #slotsPerDay: number = 1;

  constructor(tf: Timeframe, opts?: UsEquityCalendarOptions) {
    this.#tf = tf;
    this.#tz = opts?.timeZone ?? "America/New_York";
    this.#resolver = opts?.timeZoneResolver ?? US_EASTERN_FALLBACK_RESOLVER;
    const { daySet, sortedWeekdays } = parseHolidayWeekdays(opts?.holidays);
    this.#holidayDays = daySet;
    this.#holidayWeekdays = sortedWeekdays;

    if (tf.unit === "w" || tf.unit === "M" || (tf.unit === "d" && tf.n > 1)) {
      this.#delegate24x7 = new Calendar24x7(tf);
      return;
    }

    if (tf.unit === "d") {
      this.#step = DAY_SEC;
      this.#slotsPerDay = 1;
      return;
    }

    this.#step = tf.n * UNIT_SECONDS[tf.unit];
    this.#slotsPerDay = Math.max(1, Math.ceil(EQUITY_SESSION_SEC / this.#step));
  }

  #isTradingDay(dayIndex: number): boolean {
    return isMonToFri(dayIndex) && !this.#holidayDays.has(dayIndex);
  }

  #tradingDayOf(dayIndex: number): number {
    const wd = weekdayOfDayIndex(dayIndex);
    const hw = this.#holidayWeekdays;
    // Count holidays strictly before `wd`.
    let lo = 0;
    let hi = hw.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (hw[mid]! < wd) lo = mid + 1;
      else hi = mid;
    }
    return wd - lo;
  }

  #dayIndexOfTradingDay(td: number): number {
    const hw = this.#holidayWeekdays;
    // Count holidays i where hw[i] - i <= td.
    let lo = 0;
    let hi = hw.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (hw[mid]! - mid <= td) lo = mid + 1;
      else hi = mid;
    }
    return dayIndexOfWeekday(td + lo);
  }

  #nextTradingDay(startDayIndex: number): number {
    let d = startDayIndex;
    // Find first weekday >= startDayIndex.
    const dow = (((d - SAT_DAY_OFFSET) % 7) + 7) % 7;
    if (dow === 0) d += 2;
    else if (dow === 1) d += 1;
    while (this.#holidayDays.has(d)) {
      d += 1;
      const nextDow = (((d - SAT_DAY_OFFSET) % 7) + 7) % 7;
      if (nextDow === 0) d += 2;
      else if (nextDow === 1) d += 1;
    }
    return d;
  }

  #localWallUtc(dayIndex: number, secOfDay: number): number {
    const baseUtc = dayIndex * DAY_SEC + secOfDay;
    const guessUtc = baseUtc + 18_000; // EST baseline
    const off1 = this.#resolver.offsetSeconds(this.#tz, guessUtc);
    const cand = baseUtc - off1;
    const off2 = this.#resolver.offsetSeconds(this.#tz, cand);
    return off2 === off1 ? cand : baseUtc - off2;
  }

  #sessionBoundsUtc(dayIndex: number): readonly [number, number] {
    return [
      this.#localWallUtc(dayIndex, EQUITY_OPEN_SEC_OF_DAY),
      this.#localWallUtc(dayIndex, EQUITY_CLOSE_SEC_OF_DAY),
    ];
  }

  slotOf(t: number): number {
    if (this.#delegate24x7) return this.#delegate24x7.slotOf(t);

    if (this.#tf.unit === "d") {
      const aligned = alignTime(t, this.#tf);
      const dayIdx = Math.floor(aligned / DAY_SEC);
      const tdDay = this.#isTradingDay(dayIdx) ? dayIdx : this.#nextTradingDay(dayIdx);
      return cleanZero(this.#tradingDayOf(tdDay));
    }

    return this.slotAtOrAfter(t);
  }

  timeOf(k: number): number {
    if (this.#delegate24x7) return this.#delegate24x7.timeOf(k);
    const slot = Math.trunc(k);

    if (this.#tf.unit === "d") {
      return cleanZero(this.#dayIndexOfTradingDay(slot) * DAY_SEC);
    }

    const td = Math.floor(slot / this.#slotsPerDay);
    const inDay = slot - td * this.#slotsPerDay;
    const dayIndex = this.#dayIndexOfTradingDay(td);
    const open = this.#localWallUtc(dayIndex, EQUITY_OPEN_SEC_OF_DAY);
    return cleanZero(open + inDay * this.#step);
  }

  slotAtOrAfter(tSec: number): number {
    if (this.#delegate24x7) return this.#delegate24x7.slotAtOrAfter(tSec);

    if (this.#tf.unit === "d") {
      const dayIdx = Math.floor(tSec / DAY_SEC);
      const tdDay = this.#isTradingDay(dayIdx) ? dayIdx : this.#nextTradingDay(dayIdx);
      return cleanZero(this.#tradingDayOf(tdDay));
    }

    const offset = this.#resolver.offsetSeconds(this.#tz, tSec);
    const dayIdx = Math.floor((tSec + offset) / DAY_SEC);
    if (this.#isTradingDay(dayIdx)) {
      const [open, close] = this.#sessionBoundsUtc(dayIdx);
      const td = this.#tradingDayOf(dayIdx);
      if (tSec < open) return cleanZero(td * this.#slotsPerDay);
      if (tSec < close) {
        const inDay = Math.min(this.#slotsPerDay - 1, Math.floor((tSec - open) / this.#step));
        return cleanZero(td * this.#slotsPerDay + inDay);
      }
      return cleanZero((td + 1) * this.#slotsPerDay);
    }

    const nextDay = this.#nextTradingDay(dayIdx);
    return cleanZero(this.#tradingDayOf(nextDay) * this.#slotsPerDay);
  }

  isSessionBreak(k: number): boolean {
    if (this.#delegate24x7) return false;
    const slot = Math.trunc(k);

    if (this.#tf.unit === "d") {
      return this.#dayIndexOfTradingDay(slot + 1) - this.#dayIndexOfTradingDay(slot) > 1;
    }

    const inDay = ((slot % this.#slotsPerDay) + this.#slotsPerDay) % this.#slotsPerDay;
    return inDay === this.#slotsPerDay - 1;
  }
}

export type SlotCalendarOptions = UsEquityCalendarOptions;

export function createSlotCalendar(session: string, tf: Timeframe, opts?: SlotCalendarOptions): SlotCalendar {
  switch (session) {
    case "24x7":
      return new Calendar24x7(tf);
    case "24x5":
      return new Calendar24x5(tf);
    case "us-equity":
      return new CalendarUsEquity(tf, opts);
    default:
      return new Calendar24x7(tf);
  }
}
