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

/** σ ruler: measure from slot A to slot B. */
export interface MoveMeasurement {
  readonly fromSlot: number;
  readonly toSlot: number;
  readonly fromPrice: number;
  readonly toPrice: number;
  readonly bars: number;
  readonly change: number;
  readonly changePct: number;
  readonly logReturn: number;
  /** σ as of fromSlot, so the yardstick is not contaminated by the move being measured. */
  readonly sigmaPerBar: number;
  /** logReturn / (σ · √bars). The headline number: "this was a 2.4σ move". */
  readonly zScore: number;
  /** Two-sided probability of a move at least this large under a driftless normal model. Labelled as a model output. */
  readonly tailProbability: number;
}

/** Expected-move cone: bands at ±kσ√n for n future slots from the anchor. */
export interface ConeBand {
  readonly k: number;
  /** Interleaved [slot, upperPrice, lowerPrice] for n = 1..horizon. */
  readonly points: Float64Array;
}

export interface ExpectedMoveCone {
  readonly anchorSlot: number;
  readonly anchorPrice: number;
  readonly sigmaPerBar: number;
  readonly bands: readonly ConeBand[];
}
