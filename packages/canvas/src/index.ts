/**
 * @tape-b-bars/canvas: the browser host. Owns everything platform-specific and
 * nothing else:
 *   - two stacked <canvas> surfaces (base, overlay) sized for devicePixelRatio
 *   - a display-list painter (core Scene -> Canvas2D calls)
 *   - input adapters (pointer, wheel, touch, keyboard -> core Intents)
 *   - a counting Scheduler (rAF + timers) so destroy() is provably complete
 *   - ResizeObserver, Intl-backed TimeZoneResolver, cached TextMeasurer
 *
 * Implementation is WS5. This file fixes the entry point's signature so the
 * demo (WS9) and test harness (WS10) can be written against it now.
 */
import type { ChartApi, ChartOptions } from "@tape-b-bars/core";

export type { ChartApi, ChartOptions } from "@tape-b-bars/core";

export class NotImplementedError extends Error {
  constructor(what: string) {
    super(`${what} is not implemented yet (see docs/06-workstreams.md).`);
    this.name = "NotImplementedError";
  }
}

/**
 * Create a chart inside `container`. The container's size drives the chart;
 * the chart never sets the container's size (no layout feedback loops).
 */
export function createChart(container: HTMLElement, options: ChartOptions = {}): ChartApi {
  void container;
  void options;
  throw new NotImplementedError("createChart (WS5)");
}
