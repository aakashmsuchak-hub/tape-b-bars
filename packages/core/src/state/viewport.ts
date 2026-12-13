/**
 * Viewport state and interaction intents (WS3 implements the reducer).
 *
 * Input is expressed as platform-neutral INTENTS. The browser host translates
 * pointer, wheel, touch and keyboard events into intents; a Flutter host
 * translates GestureDetector callbacks into the same intents. The reducer
 * `reduceViewport(state, intent, ctx) -> state` is pure and lives in core.
 */
import type { PriceScaleMode } from "../scale/contracts.js";

export interface ViewportState {
  /** Slot (float) at the right edge of the plot. */
  readonly rightSlot: number;
  /** CSS px per slot. Clamped to [minBarSpacing, maxBarSpacing]. */
  readonly barSpacing: number;
  /** When true, new live bars keep the right edge pinned to the last slot + rightOffsetSlots. */
  readonly followLive: boolean;
  /** Empty slots kept to the right of the live bar while following. */
  readonly rightOffsetSlots: number;
  readonly priceMode: PriceScaleMode;
  /** null = autoscale to visible data. Otherwise a user-fixed range (axis drag). */
  readonly priceRange: { readonly min: number; readonly max: number } | null;
}

/** Abstract user intents. Coordinates are CSS px relative to the plot area's top-left. */
export type Intent =
  | { readonly kind: "panBy"; readonly dx: number; readonly dy: number }
  /** factor > 1 zooms in. Anchor x keeps the slot under it fixed. */
  | { readonly kind: "zoomAt"; readonly x: number; readonly factor: number }
  /** Kinetic fling after a pan, px/ms. Reducer turns it into a decaying animation driven by the scheduler. */
  | { readonly kind: "fling"; readonly vx: number }
  | { readonly kind: "stopMotion" }
  /** Drag on the price axis: scale price range around its centre. */
  | { readonly kind: "scalePrice"; readonly factor: number }
  | { readonly kind: "resetPrice" }
  | { readonly kind: "goLive" }
  | { readonly kind: "fitAll" }
  | { readonly kind: "setPriceMode"; readonly mode: PriceScaleMode }
  | { readonly kind: "hover"; readonly x: number; readonly y: number }
  | { readonly kind: "hoverEnd" }
  /** Plot area resized. Reducer keeps the right edge and bar spacing stable (no layout jump). */
  | { readonly kind: "resize"; readonly width: number; readonly height: number };

/** Crosshair / inspection state derived from a hover intent. */
export interface InspectState {
  readonly x: number;
  readonly y: number;
  /** Integer slot under the pointer, snapped to the bar centre. */
  readonly slot: number;
  readonly price: number;
}
