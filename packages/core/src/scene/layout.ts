/**
 * Pure CSS-pixel chart layout geometry and price-axis width hysteresis (WS4).
 *
 * All coordinates are CSS pixels (host scales by devicePixelRatio).
 * Zero DOM, zero timers, zero allocations beyond the returned layout structs.
 */

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface ChartLayout {
  readonly width: number;
  readonly height: number;
  readonly plot: Rect;
  readonly priceAxis: Rect;
  readonly timeAxis: Rect;
  readonly volumePane: Rect | null;
}

const DEFAULT_AXIS_WIDTH = 60;
const DEFAULT_SHRINK_DELAY_MS = 2000;
const MIN_PRICE_AXIS_WIDTH = 48;
const TIME_AXIS_HEIGHT = 24;
const VOLUME_PANE_FRAC = 0.18;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Prevents price-axis width jitter on oscillating ticks (AC-SCALE-04):
 * grows immediately when labels widen, and shrinks only after labels stay
 * strictly narrower for at least `shrinkDelayMs` continuously.
 */
export class AxisWidthHysteresis {
  readonly #initialWidth: number;
  readonly #shrinkDelayMs: number;
  #currentWidth: number;
  #shrinkStartMs: number | null = null;

  constructor(initialWidth = DEFAULT_AXIS_WIDTH, shrinkDelayMs = DEFAULT_SHRINK_DELAY_MS) {
    const safeInitial = Number.isFinite(initialWidth) && initialWidth > 0 ? initialWidth : DEFAULT_AXIS_WIDTH;
    const safeDelay = Number.isFinite(shrinkDelayMs) && shrinkDelayMs >= 0 ? shrinkDelayMs : DEFAULT_SHRINK_DELAY_MS;
    this.#initialWidth = safeInitial;
    this.#shrinkDelayMs = safeDelay;
    this.#currentWidth = safeInitial;
  }

  get currentWidth(): number {
    return this.#currentWidth;
  }

  update(requiredWidth: number, nowMs: number): number {
    if (!Number.isFinite(requiredWidth) || requiredWidth < 0 || !Number.isFinite(nowMs)) {
      return this.#currentWidth;
    }

    if (requiredWidth > this.#currentWidth) {
      this.#currentWidth = requiredWidth;
      this.#shrinkStartMs = null;
      return this.#currentWidth;
    }

    if (requiredWidth >= this.#currentWidth) {
      this.#shrinkStartMs = null;
      return this.#currentWidth;
    }

    // requiredWidth < this.#currentWidth
    if (this.#shrinkStartMs === null) {
      this.#shrinkStartMs = nowMs;
      return this.#currentWidth;
    }

    if (nowMs < this.#shrinkStartMs) {
      this.#shrinkStartMs = nowMs;
      return this.#currentWidth;
    }

    if (nowMs - this.#shrinkStartMs >= this.#shrinkDelayMs) {
      this.#currentWidth = requiredWidth;
      this.#shrinkStartMs = null;
    }

    return this.#currentWidth;
  }

  reset(width?: number): void {
    const next = width !== undefined && Number.isFinite(width) && width > 0 ? width : this.#initialWidth;
    this.#currentWidth = next;
    this.#shrinkStartMs = null;
  }
}

/**
 * Compute non-overlapping CSS-px layout regions for plot, price axis, time axis,
 * and optional volume pane (~18% of plot area height when `hasVolume === true`).
 * Degrades cleanly down to small viewports (including 360 px mobile widths).
 */
export function computeLayout(
  width: number,
  height: number,
  priceAxisWidth: number,
  hasVolume: boolean,
): ChartLayout {
  const totalW = Number.isFinite(width) && width > 0 ? width : 0;
  const totalH = Number.isFinite(height) && height > 0 ? height : 0;

  const maxAxisW = Math.max(0, Math.floor((totalW * 35) / 100));
  const minAxisW = Math.min(MIN_PRICE_AXIS_WIDTH, maxAxisW);
  const rawAxisW = Number.isFinite(priceAxisWidth) ? Math.ceil(priceAxisWidth) : DEFAULT_AXIS_WIDTH;
  const axisW = clamp(rawAxisW, minAxisW, maxAxisW);

  const timeH = totalH >= TIME_AXIS_HEIGHT * 2 ? TIME_AXIS_HEIGHT : Math.min(TIME_AXIS_HEIGHT, Math.floor(totalH * 0.25));
  const plotW = Math.max(0, totalW - axisW);
  const availH = Math.max(0, totalH - timeH);

  let volumeH = 0;
  if (hasVolume && availH > 0) {
    if (availH >= 48) {
      volumeH = Math.min(availH - 24, Math.max(12, Math.round(availH * VOLUME_PANE_FRAC)));
    } else {
      volumeH = Math.max(1, Math.floor(availH * VOLUME_PANE_FRAC));
    }
  }
  const plotH = Math.max(0, availH - volumeH);

  return {
    width: totalW,
    height: totalH,
    plot: { x: 0, y: 0, w: plotW, h: plotH },
    priceAxis: { x: plotW, y: 0, w: axisW, h: plotH },
    timeAxis: { x: 0, y: availH, w: plotW, h: timeH },
    volumePane: hasVolume ? { x: 0, y: plotH, w: plotW, h: volumeH } : null,
  };
}
