import type {ChartOptions} from "../api.js";
import {drawStudies} from "./studies.js";
import { drawLiveCone, drawRulerCone } from "./cone.js";
/**
 * Pure CSS-pixel display-list scene builder (WS4, ADR 0001, ADR 0005).
 *
 * Pixel-crisp alignment contract (DPR 1 and DPR 2+):
 *   - All coordinates emitted by core are in CSS pixels; core never inspects `devicePixelRatio`.
 *   - Horizontal and vertical hairlines, axis borders, and grid lines sit on exact CSS-px
 *     axis coordinates. Hosts snap 1-device-pixel strokes via `snapToDeviceHalfPixel(coord, dpr)`
 *     (`(Math.floor(coord * dpr) + 0.5) / dpr`), placing strokes on `n + 0.5` in device space
 *     at both DPR 1 (`.5` CSS px) and DPR 2 (`.25` / `.75` CSS px).
 *   - Candle wicks receive exact CSS-px slot centers `timeScale.slotToX(slot)` in `candles.x`,
 *     so the host painter snaps each wick center cleanly to its nearest device pixel column
 *     (`Math.round(x * dpr) + 0.5` in device space) without double-rounding distortion.
 *   - Candle body widths use `computeCandleBodyWidth(barSpacing)` = `clamp(floor(barSpacing * 0.72), 1, 28)`.
 *
 * Layer separation & viewport-bounded work (AC-HYG-02, AC-PERF-02):
 *   - Clean layers are reused by reference from `previousScene` when dimensions match.
 *   - Base layer queries ONLY visible slots via `store.floorIndex(startTime)` and exits
 *     as soon as `bar.t > endTime`, keeping per-frame work O(visible width).
 */
import type { MoveMeasurement } from "../analytics/contracts.js";
import { formatRulerSummary } from "../analytics/ruler.js";
import type { CrosshairEvent, StatusEvent } from "../api.js";
import type { AxisTick, PriceScale, SlotCalendar, TimeScale, TimeZoneResolver } from "../scale/contracts.js";
import { formatPrice } from "../scale/priceScale.js";
import type { SeriesStore } from "../series/store.js";
import type { InspectState, ViewportState } from "../state/viewport.js";
import { decomposeInZone, decomposeUtc } from "../time/calendar.js";
import { alignTime, bucketEnd, type Timeframe } from "../time/timeframe.js";
import { type BarCell, BarFlag, type GapKind, type GapRange, type PriceFormat } from "../types.js";
import type { Color, LayerId, Primitive, Scene, TextMeasurer } from "./displayList.js";
import type { ChartLayout } from "./layout.js";
import type { ChartTheme } from "./theme.js";

export interface RulerRenderState {
  readonly fromSlot: number;
  readonly toSlot: number;
  readonly fromPrice: number;
  readonly toPrice: number;
  readonly measurement: MoveMeasurement;
}

export interface SceneBuildInput {
  readonly width: number;
  readonly height: number;
  readonly layout: ChartLayout;
  readonly theme: ChartTheme;
  readonly candleStyle: "solid" | "hollow-up";
  readonly integrityOverlay: boolean;
  readonly store: SeriesStore;
  readonly calendar: SlotCalendar;
  readonly timeframe: Timeframe;
  readonly priceFormat: PriceFormat;
  readonly analysis?:ChartOptions;
  readonly hasVolume: boolean;
  readonly timeScale: TimeScale;
  readonly priceScale: PriceScale;
  readonly timeTicks: readonly AxisTick[];
  readonly priceTicks: readonly AxisTick[];
  readonly viewport: ViewportState;
  readonly inspect: InspectState | null;
  readonly crosshair: CrosshairEvent | null;
  readonly ruler: RulerRenderState | null;
  readonly gaps: readonly GapRange[];
  readonly status: StatusEvent;
  readonly latestExpectedSlot: number;
  readonly nowMs: number;
  readonly timeZone: string;
  readonly timeZones: TimeZoneResolver;
  readonly dirtyLayers: { readonly base: boolean; readonly overlay: boolean };
  readonly previousScene: Scene | null;
  readonly text?: TextMeasurer;
}

const MIN_BODY_WIDTH = 1;
const MAX_BODY_WIDTH = 28;
const BODY_WIDTH_FRAC = 0.72;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function pad2(n: number): string {
  const abs = Math.trunc(Math.abs(n));
  return abs < 10 ? `0${abs}` : String(abs);
}

/**
 * Compute crisp positive candle body width in CSS px from slot spacing.
 */
export function computeCandleBodyWidth(barSpacing: number): number {
  if (!Number.isFinite(barSpacing) || barSpacing <= 0) return MIN_BODY_WIDTH;
  return Math.max(MIN_BODY_WIDTH, Math.min(MAX_BODY_WIDTH, Math.floor(barSpacing * BODY_WIDTH_FRAC)));
}

/**
 * Snap a 1-device-pixel stroke coordinate to the center of the nearest device pixel
 * column/row, expressed back in CSS pixels. At DPR 1: `n + 0.5`; at DPR 2: `(floor(x*2) + 0.5)/2`.
 */
export function snapToDeviceHalfPixel(cssCoord: number, dpr = 1): number {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return (Math.floor(cssCoord * safeDpr) + 0.5) / safeDpr;
}

function pillTextColor(theme: ChartTheme, kind: "up" | "down" | "warning" | "accent"): Color {
  if (kind === "down" && theme.id==="light") return theme.text;
  return theme.background;
}

function formatCountdown(remainingSec: number): string {
  const clamped = Math.max(0, Math.floor(remainingSec));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${pad2(mins)}:${pad2(secs)}`;
}

function formatCrosshairTime(
  tSec: number,
  tf: Timeframe,
  timeZone: string,
  resolver: TimeZoneResolver,
): string {
  if (tf.unit === "d" || tf.unit === "w" || tf.unit === "M") {
    const dt = decomposeUtc(tSec);
    return `${dt.year}-${pad2(dt.month)}-${pad2(dt.day)}`;
  }
  const dt = decomposeInZone(tSec, timeZone, resolver);
  if (tf.unit === "s") {
    return `${pad2(dt.month)}-${pad2(dt.day)} ${pad2(dt.hour)}:${pad2(dt.minute)}:${pad2(dt.second)}`;
  }
  return `${pad2(dt.month)}-${pad2(dt.day)} ${pad2(dt.hour)}:${pad2(dt.minute)}`;
}

function formatVolumeCompact(v: number): string {
  if (!Number.isFinite(v)) return "";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

function collectVisibleBars(
  store: SeriesStore,
  calendar: SlotCalendar,
  fromSlot: number,
  toSlot: number,
): BarCell[] {
  const len = store.length;
  if (len === 0 || toSlot < fromSlot) return [];

  const startTime = calendar.timeOf(fromSlot);
  const endTime = calendar.timeOf(toSlot);
  if (endTime < startTime) return [];

  const rawStart = store.floorIndex(startTime);
  const startIdx = rawStart < 0 ? 0 : rawStart;
  const out: BarCell[] = [];

  for (let i = startIdx; i < len; i++) {
    const bar = store.at(i);
    if (bar === undefined) continue;
    if (bar.t < startTime) continue;
    if (bar.t > endTime) break;
    out.push(bar);
  }
  return out;
}

function emitGapPrimitives(
  out: Primitive[],
  input: SceneBuildInput,
  fromSlot: number,
  toSlot: number,
  bodyWidth: number,
): void {
  const { layout, theme, gaps, calendar, timeScale, priceScale, store } = input;
  const { plot } = layout;
  if (plot.w <= 0 || plot.h <= 0 || gaps.length === 0) return;

  const plotRight = plot.x + plot.w;
  const halfTick = Math.max(1.5, bodyWidth * 0.5);

  for (const gap of gaps) {
    const gFrom = calendar.slotOf(gap.from);
    const gTo = calendar.slotOf(gap.to);
    if (!Number.isFinite(gFrom) || !Number.isFinite(gTo) || gTo < fromSlot || gFrom > toSlot) {
      continue;
    }

    const visFrom = Math.max(gFrom, fromSlot);
    const visTo = Math.min(gTo, toSlot);
    const x1 = Math.max(plot.x, plot.x + timeScale.slotToX(visFrom - 0.5));
    const x2 = Math.min(plotRight, plot.x + timeScale.slotToX(visTo + 0.5));
    const gw = x2 - x1;
    if (gw <= 0) continue;

    switch (gap.kind) {
      case "missing": {
        out.push({
          op: "hatch",
          x: x1,
          y: plot.y+plot.h-6,
          w: gw,
          h: 6,
          stroke: theme.warning,
          spacing: 7,
        });

        break;
      }

      case "pending": {
        out.push({
          op: "hatch",
          x: x1,
          y: plot.y+plot.h-6,
          w: gw,
          h: 6,
          stroke: theme.accent,
          spacing: 5,
        });

        break;
      }

      case "absent-in-source": {
        out.push({
          op: "hatch",
          x: x1,
          y: plot.y+plot.h-6,
          w: gw,
          h: 6,
          stroke: theme.gapHatch,
          spacing: 9,
        });

        break;
      }

      case "no-trades": {
        const floorIdx = store.floorIndex(gap.from);
        const refBar = floorIdx >= 0 ? store.at(floorIdx) : store.first();
        const rawY = refBar !== undefined ? plot.y + priceScale.priceToY(refBar.c) : plot.y + plot.h * 0.5;
        const tickY = clamp(rawY, plot.y + 4, Math.max(plot.y + 4, plot.y + plot.h - 4));

        for (let k = visFrom; k <= visTo; k++) {
          const cx = plot.x + timeScale.slotToX(k);
          out.push({
            op: "line",
            x1: cx - halfTick,
            y1: tickY,
            x2: cx + halfTick,
            y2: tickY,
            stroke: theme.textFaint,
            width: 1.5,
          });
        }
        if (gw >= 48) {
          out.push({
            op: "text",
            x: x1 + gw / 2,
            y: plot.y + 18,
            text: "no trades",
            fill: theme.textFaint,
            font: theme.fonts.ui,
            align: "center",
            baseline: "middle",
            background: theme.surface,
          });
        }
        break;
      }
    }
  }
}

function buildBaseLayer(input: SceneBuildInput): Primitive[] {
  const {
    width,
    height,
    layout,
    theme,
    candleStyle,
    integrityOverlay,
    store,
    calendar,
    hasVolume,
    timeScale,
    priceScale,
    timeTicks,
    priceTicks,
  } = input;
  const { plot, priceAxis, timeAxis, volumePane } = layout;
  const out: Primitive[] = [];

  // 1. Background and axis gutters
  out.push({ op: "rect", x: 0, y: 0, w: width, h: height, fill: theme.background });
  out.push({ op: "rect", x: priceAxis.x, y: 0, w: priceAxis.w, h: timeAxis.y, fill: theme.surface });
  out.push({ op: "rect", x: 0, y: timeAxis.y, w: width, h: timeAxis.h, fill: theme.surface });

  if (!store.length) return out;
  const { from, to } = timeScale.visibleSlots();
  const visibleBars = collectVisibleBars(store, calendar, from, to);
  const bodyWidth = computeCandleBodyWidth(timeScale.barSpacing);

  // 2. Plot area (clipped)
  if (plot.w > 0 && plot.h > 0) {
    out.push({ op: "clip", x: plot.x, y: plot.y, w: plot.w, h: plot.h });

    // Horizontal price grid + percent zero-line
    let drewPercentZero = false;
    for (const pt of priceTicks) {
      const gy = plot.y + pt.pos;
      const isZeroPercent = priceScale.mode === "percent" && pt.weight > 1;
      if (isZeroPercent) drewPercentZero = true;
      out.push({
        op: "line",
        x1: plot.x,
        y1: gy,
        x2: plot.x + plot.w,
        y2: gy,
        stroke: isZeroPercent ? theme.gridStrong : theme.grid,
        width: 1,
      });
    }
    if (priceScale.mode === "percent" && !drewPercentZero && Number.isFinite(priceScale.base)) {
      const zy = plot.y + priceScale.priceToY(priceScale.base);
      if (zy >= plot.y && zy <= plot.y + plot.h) {
        out.push({
          op: "line",
          x1: plot.x,
          y1: zy,
          x2: plot.x + plot.w,
          y2: zy,
          stroke: theme.gridStrong,
          width: 1,
        });
      }
    }

    // Vertical time grid
    for (const tt of timeTicks) {
      const gx = plot.x + tt.pos;
      out.push({
        op: "line",
        x1: gx,
        y1: plot.y,
        x2: gx,
        y2: plot.y + plot.h,
        stroke: tt.weight >= 3 ? theme.gridStrong : theme.grid,
        width: 1,
      });
    }

    // Session break dividers (bounded by visible slots)
    if (calendar.id !== "24x7") {
      for (let k = from; k <= to; k++) {
        if (calendar.isSessionBreak(k)) {
          const bx = plot.x + (timeScale.slotToX(k) + timeScale.slotToX(k + 1)) * 0.5;
          out.push({
            op: "line",
            x1: bx,
            y1: plot.y,
            x2: bx,
            y2: plot.y + plot.h,
            stroke: theme.gridStrong,
            width: 1,
          });
        }
      }
    }

    // D1 Integrity gap rendering (all four GapKinds)
    if (integrityOverlay) {
      emitGapPrimitives(out, input, from, to, bodyWidth);
    }

    // D2 expected-move cone, under the candles so the forming bar is drawn on top of it (ADR 0016)
    drawLiveCone(out, input);

    // Batched candles primitive
    const count = visibleBars.length;
    if (count > 0) {
      const xs = new Float64Array(count);
      const opens = new Float64Array(count);
      const highs = new Float64Array(count);
      const lows = new Float64Array(count);
      const closes = new Float64Array(count);

      for (let i = 0; i < count; i++) {
        const b = visibleBars[i]!;
        const slot = calendar.slotOf(b.t);
        xs[i] = plot.x + timeScale.slotToX(slot);
        opens[i] = plot.y + priceScale.priceToY(b.o);
        highs[i] = plot.y + priceScale.priceToY(b.h);
        lows[i] = plot.y + priceScale.priceToY(b.l);
        closes[i] = plot.y + priceScale.priceToY(b.c);
      }

      out.push({
        op: "candles",
        x: xs,
        open: opens,
        high: highs,
        low: lows,
        close: closes,
        bodyWidth,
        up: theme.up,
        down: theme.down,
        wickUp: theme.upWick,
        wickDown: theme.downWick,
        hollowUp: candleStyle === "hollow-up",
      });

      // D1 Revision / Conflict markers on visible bars
      if (integrityOverlay) {
        for (let i = 0; i < count; i++) {
          const b = visibleBars[i]!;
          const hasConflict = (b.flags & BarFlag.CONFLICT) !== 0;
          const hasRevised = (b.flags & BarFlag.REVISED) !== 0;
          if (!hasConflict && !hasRevised) continue;
          const cx = xs[i]!;
          const yh = highs[i]!;
          const yl = lows[i]!;
          if (hasConflict) {
            out.push({
              op: "rect",
              x: cx - 2.5,
              y: Math.max(plot.y + 2, yh - 8),
              w: 5,
              h: 5,
              fill: theme.warning,
            });
          }
          if (hasRevised) {
            out.push({
              op: "rect",
              x: cx - 2.5,
              y: Math.min(plot.y + plot.h - 7, yl + 3),
              w: 5,
              h: 5,
              fill: theme.revision,
            });
          }
        }
      }
    }

    out.push({ op: "unclip" });
  }

  // 3. Volume pane (ONLY when hasVolume && volumePane !== null)
  if ((input.analysis?.panel ?? (hasVolume?"volume":"none"))==="volume" && volumePane !== null && volumePane.w > 0 && volumePane.h > 0) {
    out.push({
      op: "line",
      x1: volumePane.x,
      y1: volumePane.y,
      x2: volumePane.x + volumePane.w,
      y2: volumePane.y,
      stroke: theme.gridStrong,
      width: 1,
    });
    out.push({ op: "clip", x: volumePane.x, y: volumePane.y, w: volumePane.w, h: volumePane.h });

    let maxVol = 0;
    for (const b of visibleBars) {
      if (Number.isFinite(b.v) && b.v > maxVol) maxVol = b.v;
    }

    if (maxVol > 0) {
      const maxBarH = Math.max(1, volumePane.h - 4);
      const bottomY = volumePane.y + volumePane.h;
      const halfW = bodyWidth * 0.5;
      for (const b of visibleBars) {
        if (!Number.isFinite(b.v) || b.v <= 0) continue;
        const cx = volumePane.x + timeScale.slotToX(calendar.slotOf(b.t));
        const bh = Math.max(1, (b.v / maxVol) * maxBarH);
        out.push({
          op: "rect",
          x: cx - halfW,
          y: bottomY - bh,
          w: bodyWidth,
          h: bh,
          fill: b.c >= b.o ? theme.volumeUp : theme.volumeDown,
        });
      }
    }

    out.push({ op: "unclip" });
  }

  drawStudies(out,input,visibleBars);
  // 4. Axis separator lines
  out.push({
    op: "line",
    x1: priceAxis.x,
    y1: 0,
    x2: priceAxis.x,
    y2: timeAxis.y,
    stroke: theme.axisLine,
    width: 1,
  });
  out.push({
    op: "line",
    x1: 0,
    y1: timeAxis.y,
    x2: width,
    y2: timeAxis.y,
    stroke: theme.axisLine,
    width: 1,
  });

  // 5. Price axis tick labels
  const latest=store.last();
  const tagY=latest?clamp(priceScale.priceToY(latest.c),10,Math.max(10,plot.h-24)):NaN;
  for (const pt of priceTicks) {
    if(input.analysis?.onReadout && (Math.abs(pt.pos-tagY)<17 || pt.pos<7 || pt.pos>plot.h-7))continue;
    const ty = plot.y + pt.pos;
    out.push({
      op: "line",
      x1: priceAxis.x,
      y1: ty,
      x2: priceAxis.x + 4,
      y2: ty,
      stroke: theme.axisLine,
      width: 1,
    });
    out.push({
      op: "text",
      x: priceAxis.x + 8,
      y: ty,
      text: pt.label,
      fill: theme.textMuted,
      font: theme.fonts.numeric,
      align: "left",
      baseline: "middle",
    });
  }

  // 6. Time axis tick labels
  for (const tt of timeTicks) {
    const tx = timeAxis.x + tt.pos;
    out.push({
      op: "line",
      x1: tx,
      y1: timeAxis.y,
      x2: tx,
      y2: timeAxis.y + 4,
      stroke: theme.axisLine,
      width: 1,
    });
    out.push({
      op: "text",
      x: tx,
      y: timeAxis.y + timeAxis.h * 0.5,
      text: tt.label,
      fill: tt.weight >= 3 ? theme.text : theme.textMuted,
      font: theme.fonts.numeric,
      align: "center",
      baseline: "middle",
    });
  }

  return out;
}

function gapCardCopy(kind: GapKind, theme: ChartTheme): {
  readonly title: string;
  readonly body: string;
  readonly color: Color;
} {
  switch (kind) {
    case "missing":
      return {
        title: "Gap · missing",
        body: "Expected slot with no history coverage yet.",
        color: theme.warning,
      };
    case "pending":
      return {
        title: "Gap · backfilling",
        body: "Backfill request is in flight for this range.",
        color: theme.accent,
      };
    case "absent-in-source":
      return {
        title: "Gap · absent in source",
        body: "Source covered this range with no bar (reason unknown).",
        color: theme.textMuted,
      };
    case "no-trades":
      return {
        title: "Gap · no trades",
        body: "Source guarantees nothing traded in this slot.",
        color: theme.textFaint,
      };
  }
}

function buildStatusBadges(status: StatusEvent, theme: ChartTheme): { readonly label: string; readonly fill: Color }[] {
  const badges: { readonly label: string; readonly fill: Color }[] = [];

  if (status.simulated) {
    badges.push({ label: "Simulated", fill: theme.accent });
  }

  if (status.transport !== "live" && status.transport !== "idle") {
    const transportLabel =
      status.transport === "connecting"
        ? "Connecting"
        : status.transport === "stale"
          ? "Transport stale"
          : status.transport === "reconnecting"
            ? "Reconnecting"
            : status.transport === "resyncing"
              ? "Resyncing"
              : "Disconnected";
    badges.push({
      label: transportLabel,
      fill: status.transport === "reconnecting" || status.transport === "stale" || status.transport === "closed"
        ? theme.warning
        : theme.accent,
    });
  } else if (status.transport === "live" && status.freshness === "stale") {
    badges.push({ label: "Live", fill: theme.up });
  }

  if (status.freshness === "stale") {
    const ageSec = status.quoteAgeMs !== null ? Math.max(0, Math.round(status.quoteAgeMs / 1000)) : 0;
    badges.push({ label: `Stale · ${ageSec}s`, fill: theme.warning });
  } else if (status.freshness === "market-closed") {
    badges.push({ label: "Market closed", fill: theme.textMuted });
  }

  if (status.pendingRepairs > 0) {
    badges.push({ label: "Backfilling", fill: theme.accent });
  }

  return badges;
}

function buildOverlayLayer(input: SceneBuildInput): Primitive[] {
  const {
    layout,
    theme,
    integrityOverlay,
    store,
    calendar,
    timeframe,
    priceFormat,
    hasVolume,
    timeScale,
    priceScale,
    inspect,
    crosshair,
    ruler,
    status,
    nowMs,
    timeZone,
    timeZones,
  } = input;
  const { plot, priceAxis, timeAxis } = layout;
  const out: Primitive[] = [];

  // 1. Last price line + right-axis price pill + bar-close countdown
  const lastBar = store.last();
  if (lastBar !== undefined && plot.w > 0 && plot.h > 0) {
    const isStale = status.freshness === "stale";
    const isUp = lastBar.c >= lastBar.o;
    const rawLastY = plot.y + priceScale.priceToY(lastBar.c);
    const lineStroke = isStale ? theme.warning : isUp ? theme.up : theme.down;
    const lineDash = isStale ? [5, 4] : [2, 2];

    if (rawLastY >= plot.y && rawLastY <= plot.y + plot.h) {
      out.push({
        op: "line",
        x1: plot.x,
        y1: rawLastY,
        x2: plot.x + plot.w,
        y2: rawLastY,
        stroke: lineStroke,
        width: 1,
        dash: lineDash,
      });
    }

    const ageSec = status.quoteAgeMs !== null ? Math.max(0, Math.round(status.quoteAgeMs / 1000)) : 0;
    const pillLabel = isStale
      ? `Stale · ${ageSec}s`
      : formatPrice(lastBar.c, priceFormat, priceScale.mode, priceScale.base);
    const pillKind = isStale ? "warning" : isUp ? "up" : "down";
    const pillY = clamp(rawLastY, plot.y + 10, Math.max(plot.y + 10, plot.y + plot.h - 24));

    out.push({
      op: "text",
      x: priceAxis.x + 8,
      y: pillY,
      text: pillLabel,
      fill: pillTextColor(theme, pillKind),
      font: theme.fonts.numeric,
      align: "left",
      baseline: "middle",
      background: lineStroke,
    });

    if (!input.analysis?.onReadout && status.freshness !== "market-closed") {
      const nowSec = Math.floor(nowMs / 1000);
      const lastEndSec = bucketEnd(lastBar.t, timeframe);
      const activeOpen = lastEndSec > nowSec ? lastBar.t : alignTime(nowSec, timeframe);
      const remainingSec = Math.max(0, bucketEnd(activeOpen, timeframe) - nowSec);
      const countdownY = Math.min(plot.y + plot.h - 8, pillY + 15);
      out.push({
        op: "text",
        x: priceAxis.x + 8,
        y: countdownY,
        text: formatCountdown(remainingSec),
        fill: theme.textMuted,
        font: theme.fonts.numeric,
        align: "left",
        baseline: "middle",
        background: theme.surface,
      });
    }
  }

  // 2. Honest status badges in top-right of plot (transport, freshness, simulation kept distinct)
  if (plot.w > 0 && plot.h > 0) {
    const badges = input.analysis?.onReadout ? [] : buildStatusBadges(status, theme);
    let badgeY = plot.y + 12;
    const badgeX = plot.x + plot.w - 10;
    for (const badge of badges) {
      out.push({
        op: "text",
        x: badgeX,
        y: badgeY,
        text: badge.label,
        fill: badge.fill,
        font: theme.fonts.ui,
        align: "right",
        baseline: "middle",
        background: theme.surface,
      });
      badgeY += 18;
    }
  }

  // 3. D2 σ Ruler (NEVER includes any probability), with the cone it implies drawn beneath it
  drawRulerCone(out, input);
  if (ruler !== null && plot.w > 0 && plot.h > 0) {
    const xA = plot.x + timeScale.slotToX(ruler.fromSlot);
    const xB = plot.x + timeScale.slotToX(ruler.toSlot);
    const yA = plot.y + priceScale.priceToY(ruler.fromPrice);
    const yB = plot.y + priceScale.priceToY(ruler.toPrice);

    const bandX = Math.max(plot.x, Math.min(xA, xB));
    const bandRight = Math.min(plot.x + plot.w, Math.max(xA, xB));
    const bandW = Math.max(1, bandRight - bandX);

    out.push({ op: "clip", x: plot.x, y: plot.y, w: plot.w, h: plot.h });
    out.push({
      op: "rect",
      x: bandX,
      y: plot.y,
      w: bandW,
      h: plot.h,
      fill: theme.grid,
    });
    out.push({
      op: "line",
      x1: xA,
      y1: plot.y,
      x2: xA,
      y2: plot.y + plot.h,
      stroke: theme.accent,
      width: 1,
      dash: [3, 3],
    });
    out.push({
      op: "line",
      x1: xB,
      y1: plot.y,
      x2: xB,
      y2: plot.y + plot.h,
      stroke: theme.accent,
      width: 1,
      dash: [3, 3],
    });
    out.push({
      op: "line",
      x1: xA,
      y1: yA,
      x2: xB,
      y2: yB,
      stroke: theme.accent,
      width: 1.5,
      dash: [4, 3],
    });
    out.push({ op: "rect", x: xA - 3, y: yA - 3, w: 6, h: 6, fill: theme.accent });
    out.push({ op: "rect", x: xB - 3, y: yB - 3, w: 6, h: 6, fill: theme.accent });
    out.push({ op: "unclip" });

    const summary = priceFormat.usd?formatPrice(ruler.measurement.change,priceFormat)+" · "+ruler.measurement.bars+" intervals"+(ruler.measurement.status==="ok"&&Number.isFinite(ruler.measurement.zScore)?" · "+ruler.measurement.zScore.toFixed(1)+"σ":""):formatRulerSummary(ruler.measurement, priceFormat.precision);
    const pillX = clamp((xA + xB) * 0.5, plot.x + 80, Math.max(plot.x + 80, plot.x + plot.w - 80));
    const pillY = clamp(Math.min(yA, yB) - 18, plot.y + 30, Math.max(plot.y + 30, plot.y + plot.h - 16));
    out.push({
      op: "text",
      x: pillX,
      y: pillY,
      text: summary,
      fill: theme.text,
      font: theme.fonts.numeric,
      align: "center",
      baseline: "middle",
      background: theme.surface,
    });
  }

  // 4. Crosshair + OHLC readout + D1 Integrity inspection card
  if (inspect !== null && crosshair !== null && plot.w > 0 && plot.h > 0) {
    const chSlot = crosshair.time !== null ? calendar.slotOf(crosshair.time) : inspect.slot;
    const chX = plot.x + timeScale.slotToX(chSlot);
    const chY = plot.y + inspect.y;

    if (chX >= plot.x && chX <= plot.x + plot.w) {
      out.push({
        op: "line",
        x1: chX,
        y1: plot.y,
        x2: chX,
        y2: timeAxis.y,
        stroke: theme.crosshair,
        width: 1,
        dash: [4, 4],
      });
    }

    if (chY >= plot.y && chY <= plot.y + plot.h) {
      out.push({
        op: "line",
        x1: plot.x,
        y1: chY,
        x2: plot.x + plot.w,
        y2: chY,
        stroke: theme.crosshair,
        width: 1,
        dash: [4, 4],
      });
    }

    if (crosshair.time !== null) {
      const timeLabel = formatCrosshairTime(crosshair.time, timeframe, timeZone, timeZones);
      out.push({
        op: "text",
        x: clamp(chX, timeAxis.x + 36, Math.max(timeAxis.x + 36, timeAxis.x + timeAxis.w - 36)),
        y: timeAxis.y + timeAxis.h * 0.5,
        text: timeLabel,
        fill: theme.text,
        font: theme.fonts.numeric,
        align: "center",
        baseline: "middle",
        background: theme.surface,
      });
    }

    if (crosshair.price !== null && chY >= plot.y && chY <= plot.y + plot.h) {
      const priceLabel = formatPrice(crosshair.price, priceFormat, priceScale.mode, priceScale.base);
      out.push({
        op: "text",
        x: priceAxis.x + 8,
        y: clamp(chY, plot.y + 10, Math.max(plot.y + 10, plot.y + plot.h - 10)),
        text: priceLabel,
        fill: theme.text,
        font: theme.fonts.numeric,
        align: "left",
        baseline: "middle",
        background: theme.surface,
      });
    }

    // Top-left OHLC readout with ▲ / ▼ + signed change + %
    if (!input.analysis?.onReadout && crosshair.bar !== null) {
      const b = crosshair.bar;
      const change = b.c - b.o;
      const pct = b.o !== 0 ? (change / b.o) * 100 : 0;
      const arrow = change >= 0 ? "▲" : "▼";
      const sign = change > 0 ? "+" : change < 0 ? "-" : "";
      const fmt = (p: number) => formatPrice(p, priceFormat, "linear");
      const chgStr = `${sign}${fmt(Math.abs(change))}`;
      const pctStr = `${sign}${Math.abs(pct).toFixed(2)}%`;
      const volSuffix = hasVolume && Number.isFinite(b.v) ? `  V ${formatVolumeCompact(b.v)}` : "";
      const readout = `${arrow} O ${fmt(b.o)}  H ${fmt(b.h)}  L ${fmt(b.l)}  C ${fmt(b.c)}  ${chgStr} (${pctStr})${volSuffix}`;

      out.push({
        op: "text",
        x: plot.x + 10,
        y: plot.y + 14,
        text: readout,
        fill: theme.text,
        font: theme.fonts.numeric,
        align: "left",
        baseline: "middle",
        background: theme.surface,
      });
    }

    // D1 Integrity inspection card (revision or gap)
    if (integrityOverlay) {
      if (crosshair.revision !== null) {
        const rev = crosshair.revision;
        const fmt = (p: number) => formatPrice(p, priceFormat, "linear");
        const cardW = Math.min(260, Math.max(180, plot.w - 16));
        const cardH = 98;
        const preferRight = chX + 14 + cardW <= plot.x + plot.w - 6;
        const cardX = clamp(
          preferRight ? chX + 14 : chX - cardW - 14,
          plot.x + 8,
          Math.max(plot.x + 8, plot.x + plot.w - cardW - 8),
        );
        const cardY = clamp(plot.y + 30, plot.y + 8, Math.max(plot.y + 8, plot.y + plot.h - cardH - 8));

        out.push({ op: "rect", x: cardX, y: cardY, w: cardW, h: cardH, fill: theme.surface });
        out.push({ op: "rect", x: cardX, y: cardY, w: 3, h: cardH, fill: theme.revision });
        out.push({
          op: "text",
          x: cardX + 12,
          y: cardY + 14,
          text: "Revised bar",
          fill: theme.revision,
          font: theme.fonts.editorial,
          align: "left",
          baseline: "middle",
        });

        const col1X = cardX + 12;
        const col2X = cardX + Math.round(cardW * 0.52);

        out.push({
          op: "text",
          x: col1X,
          y: cardY + 32,
          text: "Live-built",
          fill: theme.textMuted,
          font: theme.fonts.numeric,
          align: "left",
          baseline: "middle",
        });
        out.push({
          op: "text",
          x: col2X,
          y: cardY + 32,
          text: "Final",
          fill: theme.textMuted,
          font: theme.fonts.numeric,
          align: "left",
          baseline: "middle",
        });

        const rows: readonly [string, number, number][] = [
          ["O", rev.provisional.o, rev.final.o],
          ["H", rev.provisional.h, rev.final.h],
          ["L", rev.provisional.l, rev.final.l],
          ["C", rev.provisional.c, rev.final.c],
        ];
        for (let r = 0; r < rows.length; r++) {
          const [label, provVal, finalVal] = rows[r]!;
          const ry = cardY + 48 + r * 13;
          out.push({
            op: "text",
            x: col1X,
            y: ry,
            text: `${label} ${fmt(provVal)}`,
            fill: theme.text,
            font: theme.fonts.numeric,
            align: "left",
            baseline: "middle",
          });
          out.push({
            op: "text",
            x: col2X,
            y: ry,
            text: `${label} ${fmt(finalVal)}`,
            fill: theme.text,
            font: theme.fonts.numeric,
            align: "left",
            baseline: "middle",
          });
        }
      } else if (crosshair.gap !== null) {
        const copy = gapCardCopy(crosshair.gap.kind, theme);
        const cardW = Math.min(280, Math.max(180, plot.w - 16));
        const cardH = 48;
        const preferRight = chX + 14 + cardW <= plot.x + plot.w - 6;
        const cardX = clamp(
          preferRight ? chX + 14 : chX - cardW - 14,
          plot.x + 8,
          Math.max(plot.x + 8, plot.x + plot.w - cardW - 8),
        );
        const cardY = clamp(plot.y + 30, plot.y + 8, Math.max(plot.y + 8, plot.y + plot.h - cardH - 8));

        out.push({ op: "rect", x: cardX, y: cardY, w: cardW, h: cardH, fill: theme.surface });
        out.push({ op: "rect", x: cardX, y: cardY, w: 3, h: cardH, fill: copy.color });
        out.push({
          op: "text",
          x: cardX + 12,
          y: cardY + 15,
          text: copy.title,
          fill: copy.color,
          font: theme.fonts.editorial,
          align: "left",
          baseline: "middle",
        });
        out.push({
          op: "text",
          x: cardX + 12,
          y: cardY + 34,
          text: copy.body,
          fill: theme.text,
          font: theme.fonts.ui,
          align: "left",
          baseline: "middle",
        });
      }
    }
  }

  return out;
}

/**
 * Build a two-layer `Scene` in CSS px, rebuilding ONLY dirty layers when `previousScene`
 * exists with matching dimensions.
 */
export function buildScene(input: SceneBuildInput): Scene {
  const { width, height, dirtyLayers, previousScene } = input;
  const dimsMatch =
    previousScene !== null &&
    previousScene.width === width &&
    previousScene.height === height;

  const layers: Partial<Record<LayerId, readonly Primitive[]>> = {};

  if (!dirtyLayers.base && dimsMatch && previousScene.layers.base !== undefined) {
    layers.base = previousScene.layers.base;
  } else {
    layers.base = buildBaseLayer(input);
  }

  if (!dirtyLayers.overlay && dimsMatch && previousScene.layers.overlay !== undefined) {
    layers.overlay = previousScene.layers.overlay;
  } else {
    layers.overlay = buildOverlayLayer(input);
  }

  return {
    width,
    height,
    layers,
  };
}
