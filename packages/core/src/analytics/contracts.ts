/**
 * Contracts for the differentiating features (WS8). See docs/01-research.md §4
 * for why these were chosen, and docs/02-architecture.md §7 for how they sit
 * on the engine.
 *
 * Both features share one volatility estimator so their numbers agree:
 * the σ ruler measures a past move in σ units, the expected-move cone projects
 * the same σ into future slots.
 */

/**
 * Per-bar volatility of log returns, EWMA (RiskMetrics-style).
 * σ²_k = λ·σ²_{k-1} + (1-λ)·r²_k, r_k = ln(c_k / c_{k-1}).
 * Units: per bar of the active timeframe. No annualisation: the chart's unit of time is the slot.
 * Returns are only taken between ADJACENT slots; a gap resets nothing but contributes no return.
 */
export interface VolatilityEstimate {
  /** Slot the estimate is as-of (inclusive). */
  readonly slot: number;
  /** σ per bar, as a log-return. */
  readonly sigma: number;
  /** Returns that contributed. Below `minSamples` the feature shows "insufficient data", never a number. */
  readonly samples: number;
}

export interface VolatilityOptions {
  /** EWMA decay. Default 0.94. */
  readonly lambda: number;
  /** Minimum returns before an estimate is shown. Default 30. */
  readonly minSamples: number;
}

/** Why a measurement has no σ figure. A missing number is always explained, never shown as 0. */
export type MeasureStatus =
  | "ok"
  /** Fewer than minSamples completed returns before the start point. */
  | "insufficient-data"
  /** σ is zero (flat series): a z-score would be infinite. */
  | "zero-volatility"
  /** Start and end are the same slot. */
  | "same-slot";

/**
 * σ ruler: measure from slot A to slot B, close to close. Answers "was this move unusual given what was
 * known at A?". σ uses COMPLETED bars up to and including A only (never the forming bar, never anything
 * after A), so the move cannot inflate its own yardstick. No probability is reported: a move chosen
 * after the fact is a selected sample, and a tail probability for it would not be calibrated.
 */
export interface MoveMeasurement {
  readonly status: MeasureStatus;
  readonly fromSlot: number;
  readonly toSlot: number;
  readonly fromPrice: number;
  readonly toPrice: number;
  /** Slots between A and B (toSlot - fromSlot), including empty ones. */
  readonly bars: number;
  /** Expected slots in (A, B] with no bar. Disclosed next to the result; σ√bars still uses slot count. */
  readonly gapSlots: number;
  readonly change: number;
  readonly changePct: number;
  readonly logReturn: number;
  /** σ per bar as of fromSlot; NaN unless status is "ok". */
  readonly sigmaPerBar: number;
  /** logReturn / (σ · √bars): "a 2.4σ move". NaN unless status is "ok". */
  readonly zScore: number;
}

/** Expected-move cone: bands at ±kσ√n for n future slots from a PINNED origin. */
export interface ConeBand {
  readonly k: number;
  /** Interleaved [slot, upperPrice, lowerPrice] for n = 1..horizon. Lognormal: P·e^{±kσ√n}. */
  readonly points: Float64Array;
}

/**
 * Conditional feature (ships only if time and review allow). The origin is pinned when the user places
 * the cone (or at the close of the bar it was placed on) and does not move with new ticks. That is what
 * lets later prices visibly breach or respect the original forecast. σ is from completed bars through
 * the origin. Future slots come from the session calendar, so no cone is drawn over closed markets.
 */
export interface ExpectedMoveCone {
  readonly originSlot: number;
  readonly originPrice: number;
  /** Unix ms when the cone was pinned. */
  readonly pinnedAt: number;
  readonly sigmaPerBar: number;
  readonly bands: readonly ConeBand[];
  /** First slot after the origin where a completed close fell outside the outermost band, if any. */
  readonly firstBreachSlot: number | null;
}

/**
 * Result of projecting a cone. When σ cannot be stated honestly the cone is null and `status` says why,
 * using the same vocabulary as the σ ruler, so the two halves of the volatility feature never disagree.
 */
export interface ConeProjection {
  readonly status: "ok" | "insufficient-data" | "zero-volatility";
  readonly cone: ExpectedMoveCone | null;
  /** Completed returns behind σ. */
  readonly samples: number;
}
