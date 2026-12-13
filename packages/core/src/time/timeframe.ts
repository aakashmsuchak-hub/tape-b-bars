/**
 * Timeframe parsing and bucket arithmetic.
 *
 * A timeframe is `<n><unit>`: s (seconds), m (minutes), h (hours), d (days),
 * w (weeks), M (calendar months). Fixed-width units (s, m, h, d) bucket by
 * integer division from an anchor; w buckets start Monday 00:00 UTC; M buckets
 * start on the 1st of the month 00:00 UTC.
 *
 * Contract for day-and-longer bars: they are keyed by the SESSION DATE at
 * 00:00 UTC, not by the exchange-local instant the session opened. A US equity
 * daily bar for 2026-12-11 has t = Date.UTC(2026, 11, 11) / 1000. This keeps
 * daily keys timezone-free and portable; the session calendar (WS2) maps a
 * session date to its real open/close instants when it needs them.
 *
 * Intraday buckets can be session-anchored (e.g. 1h bars starting 09:30 ET)
 * via `anchorSec`: bucket = floor((t - anchor) / step) * step + anchor.
 */

export type TimeUnit = "s" | "m" | "h" | "d" | "w" | "M";

export interface Timeframe {
  readonly n: number;
  readonly unit: TimeUnit;
}

const UNIT_SECONDS: Record<Exclude<TimeUnit, "M">, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
};

const TF_RE = /^([1-9][0-9]{0,3})([smhdwM])$/;

export function parseTimeframe(text: string): Timeframe {
  const m = TF_RE.exec(text);
  if (!m) throw new RangeError(`Invalid timeframe "${text}". Expected <n><s|m|h|d|w|M>, e.g. 5m.`);
  return { n: Number(m[1]), unit: m[2] as TimeUnit };
}

export function formatTimeframe(tf: Timeframe): string {
  return `${tf.n}${tf.unit}`;
}

/** Nominal bucket width in seconds. Months return 30 days and are flagged non-fixed. */
export function nominalSeconds(tf: Timeframe): number {
  return tf.unit === "M" ? tf.n * 30 * 86400 : tf.n * UNIT_SECONDS[tf.unit];
}

export function isFixedWidth(tf: Timeframe): boolean {
  return tf.unit !== "M" && tf.unit !== "w";
}

/** 1970-01-05 was a Monday. */
const MONDAY_EPOCH = 4 * 86400;

function floorDiv(a: number, b: number): number {
  return Math.floor(a / b);
}

/**
 * Align a Unix-seconds instant to the open of its bucket.
 * `anchorSec` only applies to fixed-width timeframes.
 */
export function alignTime(tSec: number, tf: Timeframe, anchorSec = 0): number {
  const t = Math.floor(tSec);
  switch (tf.unit) {
    case "w": {
      const step = tf.n * UNIT_SECONDS.w;
      return floorDiv(t - MONDAY_EPOCH, step) * step + MONDAY_EPOCH;
    }
    case "M": {
      const d = new Date(t * 1000);
      const monthIndex = d.getUTCFullYear() * 12 + d.getUTCMonth();
      const aligned = monthIndex - (((monthIndex % tf.n) + tf.n) % tf.n);
      return Date.UTC(Math.floor(aligned / 12), aligned % 12, 1) / 1000;
    }
    default: {
      const step = tf.n * UNIT_SECONDS[tf.unit];
      return floorDiv(t - anchorSec, step) * step + anchorSec;
    }
  }
}

/** Step an aligned bucket open by `delta` buckets (delta may be negative). */
export function stepTime(alignedSec: number, tf: Timeframe, delta: number, anchorSec = 0): number {
  if (tf.unit === "M") {
    const d = new Date(alignedSec * 1000);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + delta * tf.n, 1) / 1000;
  }
  const step = tf.n * UNIT_SECONDS[tf.unit];
  return alignTime(alignedSec, tf, anchorSec) + delta * step;
}

/** Exclusive close boundary of the bucket that opens at `alignedSec`. */
export function bucketEnd(alignedSec: number, tf: Timeframe, anchorSec = 0): number {
  return stepTime(alignedSec, tf, 1, anchorSec);
}

/** Whole buckets from `a` to `b` (both aligned). Exact for months and weeks too. */
export function bucketsBetween(a: number, b: number, tf: Timeframe): number {
  if (tf.unit === "M") {
    const da = new Date(a * 1000);
    const db = new Date(b * 1000);
    const months = (db.getUTCFullYear() - da.getUTCFullYear()) * 12 + (db.getUTCMonth() - da.getUTCMonth());
    return Math.trunc(months / tf.n);
  }
  return Math.round((b - a) / (tf.n * UNIT_SECONDS[tf.unit]));
}
