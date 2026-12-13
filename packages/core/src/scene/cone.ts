/**
 * Expected-move cone rendering (ADR 0016). Two entry points share one look:
 *   - drawLiveCone: base layer, from the last completed bar (or a pinned bar) into future slots.
 *   - drawRulerCone: overlay layer, from the σ ruler's start to its end, so the measured move can be
 *     read against the 1σ and 2σ bands that were knowable at the start.
 *
 * Visual grammar, in paint order:
 *   2σ mist → 1σ mist (both fade toward the horizon) → flat median hairline (no drift) →
 *   dotted 2σ edges → solid 1σ edges → apex → first-breach marker → labels → caption.
 * Colours come only from theme.cone: neutral silver, never the up/down hues.
 */
import { CONE_BAND_KS, formingSlotOf, liveConeOrigin, projectCone, resolveConeOption } from "../analytics/cone.js";
import type { ConeProjection, ExpectedMoveCone } from "../analytics/contracts.js";
import { formatPrice } from "../scale/priceScale.js";
import type { SceneBuildInput } from "./builder.js";
import type { FontSpec, Primitive } from "./displayList.js";

const LABEL_GAP_PX = 13;
/** Below this plot width (phones), labels drop prices and the caption shortens: the axis carries the scale. */
const COMPACT_PLOT_PX = 480;

function coneSettings(input: SceneBuildInput) {
  return resolveConeOption(input.analysis?.cone);
}

function formingSlot(input: SceneBuildInput): number | undefined {
  return formingSlotOf(input.store, input.calendar);
}

function smaller(font: FontSpec, size: number, weight: FontSpec["weight"] = font.weight): FontSpec {
  return { family: font.family, size, weight };
}

/** σ per bar as a readable percentage: 0.214%, 0.0381%. */
export function formatSigmaPct(sigma: number): string {
  const pct = sigma * 100;
  return pct >= 0.1 ? `${pct.toFixed(2)}%` : `${pct.toPrecision(2)}%`;
}

interface Geometry {
  /** Visible point count (apex included). */
  readonly count: number;
  readonly xs: Float64Array;
  /** ys[bandIndex][2 * i] = upper y, ys[bandIndex][2 * i + 1] = lower y. */
  readonly ys: Float64Array[];
}

/** Map a cone to pixels, truncated at the plot's right edge (no work past what is visible). */
function geometry(input: SceneBuildInput, cone: ExpectedMoveCone): Geometry | null {
  const { layout: { plot }, timeScale, priceScale } = input;
  const total = cone.bands[0]!.points.length / 3;
  const xs = new Float64Array(total);
  let count = 0;
  for (let i = 0; i < total; i++) {
    const x = plot.x + timeScale.slotToX(cone.bands[0]!.points[i * 3]!);
    xs[i] = x;
    count = i + 1;
    if (x > plot.x + plot.w) break;
  }
  if (count < 2 || xs[count - 1]! < plot.x) return null;
  const ys = cone.bands.map((band) => {
    const y = new Float64Array(count * 2);
    for (let i = 0; i < count; i++) {
      y[i * 2] = plot.y + priceScale.priceToY(band.points[i * 3 + 1]!);
      y[i * 2 + 1] = plot.y + priceScale.priceToY(band.points[i * 3 + 2]!);
    }
    return y;
  });
  return { count, xs: xs.subarray(0, count), ys };
}

function edge(g: Geometry, band: number, side: 0 | 1): Float64Array {
  const pts = new Float64Array(g.count * 2);
  for (let i = 0; i < g.count; i++) {
    pts[i * 2] = g.xs[i]!;
    pts[i * 2 + 1] = g.ys[band]![i * 2 + side]!;
  }
  return pts;
}

function paintBands(out: Primitive[], input: SceneBuildInput, cone: ExpectedMoveCone, g: Geometry, emphasis: number): void {
  const { theme, layout: { plot }, priceScale } = input;
  const c = theme.cone;
  const outer = CONE_BAND_KS.length - 1;

  out.push({ op: "clip", x: plot.x, y: plot.y, w: plot.w, h: plot.h });
  // Mists: outer first, inner on top, so the 1σ core reads denser than the 2σ shoulder.
  for (const b of [outer, 0]) {
    out.push({
      op: "area",
      upper: edge(g, b, 0),
      lower: edge(g, b, 1),
      fill: b === 0 ? c.innerFill : c.outerFill,
      fadeTo: b === 0 ? c.innerFillFar : c.outerFillFar,
    });
  }
  // Flat median: the picture itself says "no drift".
  const midY = plot.y + priceScale.priceToY(cone.originPrice);
  out.push({ op: "line", x1: g.xs[0]!, y1: midY, x2: g.xs[g.count - 1]!, y2: midY, stroke: c.outerEdge, width: 1, dash: [1, 5] });
  for (const side of [0, 1] as const) {
    out.push({ op: "polyline", points: edge(g, outer, side), stroke: c.outerEdge, width: 1, dash: [2, 3] });
  }
  for (const side of [0, 1] as const) {
    out.push({ op: "polyline", points: edge(g, 0, side), stroke: c.innerEdge, width: 1.25 * emphasis });
  }
  // Apex: the close the projection is measured from.
  out.push({ op: "rect", x: g.xs[0]! - 2, y: midY - 2, w: 4, h: 4, fill: c.innerEdge });
  // First completed close outside 2σ (pinned and ruler cones; the live cone has no completed bars ahead).
  if (cone.firstBreachSlot !== null) {
    const n = cone.firstBreachSlot - cone.originSlot;
    const bar = input.store.at(input.store.indexOf(input.calendar.timeOf(cone.firstBreachSlot)));
    if (bar !== undefined && n < g.count) {
      const bx = g.xs[n]!;
      const by = plot.y + priceScale.priceToY(bar.c);
      out.push({ op: "rect", x: bx - 3.5, y: by - 3.5, w: 7, h: 7, fill: c.breach });
      out.push({ op: "rect", x: bx - 1.5, y: by - 1.5, w: 3, h: 3, fill: theme.background });
    }
  }
  out.push({ op: "unclip" });
}

/** Labels ride the visible end of each edge. Lower-priority labels are dropped rather than overlapped. */
function paintLabels(out: Primitive[], input: SceneBuildInput, cone: ExpectedMoveCone, g: Geometry, withPrices: boolean): number[] {
  const { theme, layout: { plot }, priceScale, priceFormat } = input;
  const font = smaller(theme.fonts.numeric, 10, 500);
  const i = g.count - 1;
  const endX = Math.min(g.xs[i]!, plot.x + plot.w);
  const roomRight = plot.x + plot.w - endX;
  const align: "left" | "right" = roomRight >= 86 ? "left" : "right";
  const x = align === "left" ? endX + 6 : endX - 6;
  const placed: number[] = [];
  // Outer band first: it is the frame of the cone; 1σ labels yield when crowded.
  for (const b of [CONE_BAND_KS.length - 1, 0]) {
    const k = CONE_BAND_KS[b]!;
    for (const side of [0, 1] as const) {
      const y = g.ys[b]![i * 2 + side]!;
      if (y < plot.y + 6 || y > plot.y + plot.h - 6) continue;
      if (placed.some((p) => Math.abs(p - y) < LABEL_GAP_PX)) continue;
      const price = cone.bands[b]!.points[i * 3 + 1 + side]!;
      const sign = side === 0 ? "+" : "−";
      const text = withPrices ? `${sign}${k}σ  ${formatPrice(price, priceFormat, priceScale.mode, priceScale.base)}` : `${sign}${k}σ`;
      if (align === "left") {
        // Room beyond the cone: label sits level with the edge it names.
        out.push({ op: "text", x, y, text, fill: theme.cone.label, font, align, baseline: "middle" });
      } else {
        // Cone runs to the axis: tuck the label just outside the edge (above upper, below lower) so text
        // never sits on a line.
        out.push({
          op: "text",
          x: endX,
          y: side === 0 ? y - 4 : y + 4,
          text,
          fill: theme.cone.label,
          font,
          align: "right",
          baseline: side === 0 ? "bottom" : "top",
        });
      }
      placed.push(y);
    }
  }
  return placed;
}

function caption(out: Primitive[], input: SceneBuildInput, text: string, x: number, y: number, align: "left" | "right"): void {
  const { theme, layout: { plot } } = input;
  out.push({
    op: "text",
    x,
    y: Math.max(plot.y + 10, Math.min(plot.y + plot.h - 10, y)),
    text,
    fill: theme.cone.label,
    font: smaller(theme.fonts.ui, 10, 500),
    align,
    baseline: "middle",
  });
}

function unavailableText(p: ConeProjection): string {
  return p.status === "zero-volatility"
    ? "σ cone · zero volatility"
    : `σ cone · needs 30 completed returns (${p.samples} so far)`;
}

/** Base layer: the live (or pinned) cone. Returns silently when the option is off. */
export function drawLiveCone(out: Primitive[], input: SceneBuildInput): void {
  const settings = coneSettings(input);
  const { layout: { plot }, timeScale, priceScale } = input;
  if (settings === null || plot.w <= 0 || plot.h <= 0) return;
  const origin = liveConeOrigin(input.store, input.calendar, input.timeframe, settings.anchorTime);
  if (origin === null) return;

  const projection = projectCone(input.store, input.calendar, input.timeframe, origin, settings.horizon, undefined, formingSlot(input));
  if (projection.cone === null) {
    const bar = input.store.at(input.store.indexOf(input.calendar.timeOf(origin)));
    if (bar === undefined) return;
    const x = plot.x + timeScale.slotToX(origin) + 14;
    if (x < plot.x || x > plot.x + plot.w - 40) return;
    caption(out, input, unavailableText(projection), x, plot.y + priceScale.priceToY(bar.c) - 16, "left");
    return;
  }

  const cone = projection.cone;
  const g = geometry(input, cone);
  if (g === null) return;
  paintBands(out, input, cone, g, 1);
  const compact = plot.w < COMPACT_PLOT_PX;
  const placed = paintLabels(out, input, cone, g, !compact);

  const i = g.count - 1;
  const endX = Math.min(g.xs[i]!, plot.x + plot.w);
  const align: "left" | "right" = plot.x + plot.w - endX >= 86 ? "left" : "right";
  // Below the lowest label (labels tucked under an edge extend ~14 px further down).
  const lowest = Math.max(...placed, g.ys[CONE_BAND_KS.length - 1]![i * 2 + 1]!) + (align === "right" ? 12 : 0);
  const horizonShown = i < settings.horizon ? `${i} of ${settings.horizon}` : `${settings.horizon}`;
  const pinned = settings.anchorTime !== undefined ? "pinned · " : "";
  caption(
    out,
    input,
    compact
      ? `${pinned}σ ${formatSigmaPct(cone.sigmaPerBar)}/bar · no drift`
      : `${pinned}σ ${formatSigmaPct(cone.sigmaPerBar)} per bar · ${horizonShown} bars · no drift assumed`,
    align === "left" ? endX + 6 : endX,
    lowest + 16,
    align,
  );
}

/** Overlay layer: a cone from the ruler's start through its end, while measuring. */
export function drawRulerCone(out: Primitive[], input: SceneBuildInput): void {
  const settings = coneSettings(input);
  const r = input.ruler;
  if (settings === null || !settings.withRuler || r === null || r.measurement.status !== "ok") return;
  const bars = r.measurement.toSlot - r.measurement.fromSlot;
  if (bars < 1) return;
  const projection = projectCone(input.store, input.calendar, input.timeframe, r.measurement.fromSlot, bars, undefined, formingSlot(input));
  if (projection.cone === null) return;
  const g = geometry(input, projection.cone);
  if (g === null) return;
  paintBands(out, input, projection.cone, g, 1);
  paintLabels(out, input, projection.cone, g, false);
}
