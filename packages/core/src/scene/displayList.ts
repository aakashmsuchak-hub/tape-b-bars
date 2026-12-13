/**
 * The renderer contract (ADR 0001). Core builds a display list of primitives
 * in CSS pixels; a host paints it. The Canvas2D painter is ~200 lines; a
 * Flutter CustomPainter is the same size. Nothing above this boundary knows
 * what a canvas is.
 *
 * Encoding (plain objects vs a packed Float64Array command buffer) is open
 * until the WS4/WS5 benchmark (docs/10-open-questions.md Q4). Keep consumers
 * reading through these types so the encoding can change behind them.
 */

/** Colors are CSS-style strings resolved by the theme in core ("#rrggbb" or "rgba(r,g,b,a)"). Hosts parse once and cache. */
export type Color = string;

export type Primitive =
  | { readonly op: "rect"; readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly fill: Color }
  | {
      readonly op: "line";
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly stroke: Color;
      readonly width: number;
      /** Dash pattern in px, e.g. [4, 4]. Empty = solid. */
      readonly dash?: readonly number[];
    }
  | {
      readonly op: "polyline";
      /** Interleaved x0,y0,x1,y1,... */
      readonly points: Float64Array;
      readonly stroke: Color;
      readonly width: number;
      /** Dash pattern in px along the path. Empty or omitted = solid. */
      readonly dash?: readonly number[];
    }
  | {
      readonly op: "area";
      /** Interleaved upper boundary x,y pairs, left to right. */
      readonly upper: Float64Array;
      /** Interleaved lower boundary x,y pairs, left to right. */
      readonly lower: Float64Array;
      readonly fill: Color;
      /**
       * Optional horizontal fade: `fill` at the leftmost x, blending linearly to `fadeTo` at the rightmost.
       * Hosts map it to a linear gradient (Canvas2D createLinearGradient, Flutter LinearGradient shader).
       */
      readonly fadeTo?: Color;
    }
  /**
   * Batched candles: one primitive per colour run keeps draw calls low.
   * Arrays are parallel; wicks and bodies are drawn with crisp-pixel alignment by the host.
   */
  | {
      readonly op: "candles";
      readonly x: Float64Array;
      readonly open: Float64Array;
      readonly high: Float64Array;
      readonly low: Float64Array;
      readonly close: Float64Array;
      readonly bodyWidth: number;
      readonly up: Color;
      readonly down: Color;
      readonly wickUp: Color;
      readonly wickDown: Color;
      readonly hollowUp?: boolean;
    }
  /** Diagonal hatch for gaps and other integrity markers. */
  | { readonly op: "hatch"; readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly stroke: Color; readonly spacing: number }
  | {
      readonly op: "text";
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly fill: Color;
      readonly font: FontSpec;
      readonly align: "left" | "center" | "right";
      readonly baseline: "top" | "middle" | "bottom";
      /** Optional pill behind the text (axis labels, last-price tag). */
      readonly background?: Color;
    }
  | { readonly op: "clip"; readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  | { readonly op: "unclip" };

export interface FontSpec {
  readonly family: string;
  readonly size: number;
  readonly weight: 400 | 500 | 600 | 700;
}

/**
 * Layers repaint independently. The host owns one surface per layer (two
 * canvases on web: `base` holds grid, series, axes; `overlay` holds crosshair
 * and hover). A 1 Hz tick repaints `base` only; pointer motion repaints
 * `overlay` only.
 */
export type LayerId = "base" | "overlay";

export interface Scene {
  readonly width: number;
  readonly height: number;
  readonly layers: Readonly<Partial<Record<LayerId, readonly Primitive[]>>>;
}

/** Host-supplied text measurement, needed for axis width and label collision. Cached by (font, text). */
export interface TextMeasurer {
  measure(text: string, font: FontSpec): number;
}
