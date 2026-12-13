/// Display-list scene building (subset of packages/core/src/scene/builder.ts + cone.ts): background,
/// grid, gaps, expected-move cone, candles, axes, last price, crosshair. Same layering, colours and
/// label placement as the web engine. Agent Lens studies and integrity inspection cards are not yet
/// ported (docs/porting-flutter.md).
library;

import 'dart:math' as math;
import 'dart:typed_data';

import 'analytics.dart';
import 'calendar.dart';
import 'display_list.dart';
import 'layout.dart';
import 'scales.dart';
import 'store.dart';
import 'theme.dart';
import 'timeframe.dart';
import 'types.dart';

class Crosshair {
  const Crosshair(this.x, this.y, this.slot, this.price, this.time);
  final double x, y, price;
  final int slot;
  final int time;
}

class SceneInput {
  const SceneInput({
    required this.width,
    required this.height,
    required this.layout,
    required this.theme,
    required this.store,
    required this.calendar,
    required this.timeframe,
    required this.priceFormat,
    required this.timeScale,
    required this.priceScale,
    required this.timeTicks,
    required this.priceTicks,
    required this.timeZone,
    required this.timeZones,
    required this.text,
    this.coneHorizon,
    this.crosshair,
    this.simulated = false,
    this.statusLabel,
  });
  final double width, height;
  final ChartLayout layout;
  final ChartTheme theme;
  final ReferenceSeriesStore store;
  final SlotCalendar calendar;
  final Timeframe timeframe;
  final PriceFormat priceFormat;
  final TimeScale timeScale;
  final PriceScale priceScale;
  final List<AxisTick> timeTicks, priceTicks;
  final String timeZone;
  final TimeZoneResolver timeZones;
  final TextMeasurer text;

  /// Null = cone off.
  final int? coneHorizon;
  final Crosshair? crosshair;
  final bool simulated;
  final String? statusLabel;
}

double computeCandleBodyWidth(double barSpacing) =>
    !barSpacing.isFinite || barSpacing <= 0 ? 1 : (barSpacing * 0.78).floorToDouble().clamp(1, 28).toDouble();

Scene buildScene(SceneInput input) => Scene(width: input.width, height: input.height, base: _base(input), overlay: _overlay(input));

List<Primitive> _base(SceneInput i) {
  final t = i.theme;
  final l = i.layout;
  final plot = l.plot, pa = l.priceAxis, ta = l.timeAxis;
  final out = <Primitive>[
    RectOp(0, 0, i.width, i.height, t.background),
    RectOp(pa.x, 0, pa.w, ta.y, t.surface),
    RectOp(0, ta.y, i.width, ta.h, t.surface),
  ];
  if (plot.w > 0 && plot.h > 0) {
    out.add(ClipOp(plot.x, plot.y, plot.w, plot.h));
    for (final pt in i.priceTicks) {
      out.add(LineOp(plot.x, plot.y + pt.pos, plot.x + plot.w, plot.y + pt.pos, t.grid, 1));
    }
    for (final tt in i.timeTicks) {
      out.add(LineOp(plot.x + tt.pos, plot.y, plot.x + tt.pos, plot.y + plot.h, tt.weight >= TimeTickWeight.day ? t.gridStrong : t.grid, 1));
    }
    if (i.store.length > 0) {
      final vis = i.timeScale.visibleSlots();
      final bars = <BarCell>[];
      final start = math.max(0, i.store.floorIndex(i.calendar.timeOf(vis.from)));
      final endT = i.calendar.timeOf(vis.to);
      for (var k = start; k < i.store.length; k++) {
        final b = i.store.at(k)!;
        if (b.t > endT) break;
        if (i.calendar.slotOf(b.t) >= vis.from) bars.add(b);
      }
      _gaps(out, i, bars);
      if (i.coneHorizon != null) _liveCone(out, i);
      if (bars.isNotEmpty) {
        final n = bars.length;
        final xs = Float64List(n), os = Float64List(n), hs = Float64List(n), ls = Float64List(n), cs = Float64List(n);
        for (var k = 0; k < n; k++) {
          final b = bars[k];
          xs[k] = plot.x + i.timeScale.slotToX(i.calendar.slotOf(b.t));
          os[k] = plot.y + i.priceScale.priceToY(b.o);
          hs[k] = plot.y + i.priceScale.priceToY(b.h);
          ls[k] = plot.y + i.priceScale.priceToY(b.l);
          cs[k] = plot.y + i.priceScale.priceToY(b.c);
        }
        out.add(CandlesOp(
            x: xs, open: os, high: hs, low: ls, close: cs, bodyWidth: computeCandleBodyWidth(i.timeScale.barSpacing), up: t.up, down: t.down, wickUp: t.upWick, wickDown: t.downWick));
      }
    }
    out.add(const UnclipOp());
  }
  out
    ..add(LineOp(pa.x, 0, pa.x, ta.y, t.axisLine, 1))
    ..add(LineOp(0, ta.y, i.width, ta.y, t.axisLine, 1));
  for (final pt in i.priceTicks) {
    final ty = plot.y + pt.pos;
    out
      ..add(LineOp(pa.x, ty, pa.x + 4, ty, t.axisLine, 1))
      ..add(TextOp(x: pa.x + 8, y: ty, text: pt.label, fill: t.textMuted, font: t.fonts.numeric, align: TextAlign.left, baseline: TextBaseline.middle));
  }
  for (final tt in i.timeTicks) {
    final tx = ta.x + tt.pos;
    out
      ..add(LineOp(tx, ta.y, tx, ta.y + 4, t.axisLine, 1))
      ..add(TextOp(
          x: tx,
          y: ta.y + ta.h * 0.5,
          text: tt.label,
          fill: tt.weight >= TimeTickWeight.day ? t.text : t.textMuted,
          font: t.fonts.numeric,
          align: TextAlign.center,
          baseline: TextBaseline.middle));
  }
  return out;
}

/// Expected slots between visible bars with no bar: hatched, as in the web integrity overlay ("missing").
void _gaps(List<Primitive> out, SceneInput i, List<BarCell> bars) {
  final plot = i.layout.plot;
  for (var k = 1; k < bars.length; k++) {
    final a = i.calendar.slotOf(bars[k - 1].t), b = i.calendar.slotOf(bars[k].t);
    if (b - a <= 1) continue;
    final x0 = plot.x + i.timeScale.slotToX(a + 0.5), x1 = plot.x + i.timeScale.slotToX(b - 0.5);
    out.add(HatchOp(x0, plot.y, x1 - x0, plot.h, i.theme.gapHatch, 6));
  }
}

String formatSigmaPct(double sigma) {
  final pct = sigma * 100;
  return pct >= 0.1 ? '${pct.toStringAsFixed(2)}%' : '${pct.toStringAsPrecision(2)}%';
}

void _liveCone(List<Primitive> out, SceneInput i) {
  final origin = liveConeOrigin(i.store, i.calendar, i.timeframe);
  if (origin == null) return;
  final p = projectCone(i.store, i.calendar, i.timeframe, origin, i.coneHorizon!, defaultVolatilityOptions, formingSlotOf(i.store, i.calendar));
  final plot = i.layout.plot;
  final cone = p.cone;
  if (cone == null) {
    final x = plot.x + i.timeScale.slotToX(origin) + 14;
    final bar = i.store.at(i.store.indexOf(i.calendar.timeOf(origin)));
    if (bar == null || x < plot.x || x > plot.x + plot.w - 40) return;
    out.add(TextOp(
        x: x,
        y: plot.y + i.priceScale.priceToY(bar.c) - 16,
        text: p.status == ConeStatus.zeroVolatility ? 'σ cone · zero volatility' : 'σ cone · needs 30 completed returns (${p.samples} so far)',
        fill: i.theme.cone.label,
        font: i.theme.fonts.ui.copyWith(size: 10, weight: 500),
        align: TextAlign.left,
        baseline: TextBaseline.middle));
    return;
  }
  final total = cone.bands.first.points.length ~/ 3;
  final xs = <double>[];
  for (var k = 0; k < total; k++) {
    final x = plot.x + i.timeScale.slotToX(cone.bands.first.points[k * 3]);
    xs.add(x);
    if (x > plot.x + plot.w) break;
  }
  if (xs.length < 2 || xs.last < plot.x) return;
  final count = xs.length;
  Float64List edge(ConeBand band, int side) {
    final pts = Float64List(count * 2);
    for (var k = 0; k < count; k++) {
      pts[k * 2] = xs[k];
      pts[k * 2 + 1] = plot.y + i.priceScale.priceToY(band.points[k * 3 + 1 + side]);
    }
    return pts;
  }

  final c = i.theme.cone;
  final inner = cone.bands.first, outer = cone.bands.last;
  out
    ..add(AreaOp(edge(outer, 0), edge(outer, 1), c.outerFill, fadeTo: c.outerFillFar))
    ..add(AreaOp(edge(inner, 0), edge(inner, 1), c.innerFill, fadeTo: c.innerFillFar));
  final midY = plot.y + i.priceScale.priceToY(cone.originPrice);
  out
    ..add(LineOp(xs.first, midY, xs.last, midY, c.outerEdge, 1, dash: const [1, 5]))
    ..add(PolylineOp(edge(outer, 0), c.outerEdge, 1, dash: const [2, 3]))
    ..add(PolylineOp(edge(outer, 1), c.outerEdge, 1, dash: const [2, 3]))
    ..add(PolylineOp(edge(inner, 0), c.innerEdge, 1.25))
    ..add(PolylineOp(edge(inner, 1), c.innerEdge, 1.25))
    ..add(RectOp(xs.first - 2, midY - 2, 4, 4, c.innerEdge));
  // Labels tucked outside the edge they name; compact (no prices) on narrow plots, as on the web.
  final compact = plot.w < 480;
  final font = i.theme.fonts.numeric.copyWith(size: 10, weight: 500);
  final endX = math.min(xs.last, plot.x + plot.w);
  final last = count - 1;
  final placed = <double>[];
  for (final band in [outer, inner]) {
    for (final side in const [0, 1]) {
      final price = band.points[last * 3 + 1 + side];
      final y = plot.y + i.priceScale.priceToY(price);
      if (y < plot.y + 6 || y > plot.y + plot.h - 6 || placed.any((q) => (q - y).abs() < 13)) continue;
      final sign = side == 0 ? '+' : '−';
      out.add(TextOp(
          x: endX,
          y: side == 0 ? y - 4 : y + 4,
          text: compact ? '$sign${band.k}σ' : '$sign${band.k}σ  ${formatPrice(price, i.priceFormat, i.priceScale.mode, i.priceScale.base)}',
          fill: c.label,
          font: font,
          align: TextAlign.right,
          baseline: side == 0 ? TextBaseline.bottom : TextBaseline.top));
      placed.add(y);
    }
  }
  final lowest = [...placed, plot.y + i.priceScale.priceToY(outer.points[last * 3 + 2])].reduce(math.max) + 12;
  final horizon = i.coneHorizon!;
  final shown = last < horizon ? '$last of $horizon' : '$horizon';
  out.add(TextOp(
      x: endX,
      y: math.min(plot.y + plot.h - 10, lowest + 16),
      text: compact ? 'σ ${formatSigmaPct(cone.sigmaPerBar)}/bar · no drift' : 'σ ${formatSigmaPct(cone.sigmaPerBar)} per bar · $shown bars · no drift assumed',
      fill: c.label,
      font: i.theme.fonts.ui.copyWith(size: 10, weight: 500),
      align: TextAlign.right,
      baseline: TextBaseline.middle));
}

List<Primitive> _overlay(SceneInput i) {
  final t = i.theme;
  final plot = i.layout.plot, pa = i.layout.priceAxis, ta = i.layout.timeAxis;
  final out = <Primitive>[];
  final last = i.store.last();
  if (last != null && plot.w > 0 && plot.h > 0) {
    final up = last.c >= last.o;
    final y = plot.y + i.priceScale.priceToY(last.c);
    final stroke = up ? t.up : t.down;
    if (y >= plot.y && y <= plot.y + plot.h) out.add(LineOp(plot.x, y, plot.x + plot.w, y, stroke, 1, dash: const [2, 2]));
    out.add(TextOp(
        x: pa.x + 8,
        y: y.clamp(plot.y + 10, math.max(plot.y + 10, plot.y + plot.h - 24)).toDouble(),
        text: formatPrice(last.c, i.priceFormat, i.priceScale.mode, i.priceScale.base),
        fill: !up && t.id == 'light' ? t.text : (up ? t.background : downLabelInk),
        font: t.fonts.numeric,
        align: TextAlign.left,
        baseline: TextBaseline.middle,
        background: stroke));
  }
  final badges = [if (i.simulated) 'Simulated', if (i.statusLabel != null) i.statusLabel!];
  var by = plot.y + 12;
  for (final b in badges) {
    out.add(TextOp(x: plot.x + plot.w - 10, y: by, text: b, fill: t.accent, font: t.fonts.ui, align: TextAlign.right, baseline: TextBaseline.middle, background: t.surface));
    by += 18;
  }
  final ch = i.crosshair;
  if (ch != null && plot.w > 0) {
    final x = plot.x + i.timeScale.slotToX(ch.slot);
    out
      ..add(LineOp(x, plot.y, x, ta.y, t.crosshair, 1, dash: const [4, 4]))
      ..add(LineOp(plot.x, plot.y + ch.y, plot.x + plot.w, plot.y + ch.y, t.crosshair, 1, dash: const [4, 4]))
      ..add(TextOp(
          x: x.clamp(ta.x + 36, math.max(ta.x + 36, ta.x + ta.w - 36)).toDouble(),
          y: ta.y + ta.h * 0.5,
          text: _crosshairTime(ch.time, i),
          fill: t.text,
          font: t.fonts.numeric,
          align: TextAlign.center,
          baseline: TextBaseline.middle,
          background: t.surface))
      ..add(TextOp(
          x: pa.x + 8,
          y: plot.y + ch.y,
          text: formatPrice(ch.price, i.priceFormat, i.priceScale.mode, i.priceScale.base),
          fill: t.text,
          font: t.fonts.numeric,
          align: TextAlign.left,
          baseline: TextBaseline.middle,
          background: t.surface));
  }
  return out;
}

String _two(int n) => n < 10 ? '0$n' : '$n';

String _crosshairTime(int tSec, SceneInput i) {
  final tf = i.timeframe;
  if (tf.unit == TimeUnit.d || tf.unit == TimeUnit.w || tf.unit == TimeUnit.month) {
    final dt = decomposeUtc(tSec);
    return '${dt.year}-${_two(dt.month)}-${_two(dt.day)}';
  }
  final dt = decomposeInZone(tSec, i.timeZone, i.timeZones);
  final hm = '${_two(dt.month)}-${_two(dt.day)} ${_two(dt.hour)}:${_two(dt.minute)}';
  return tf.unit == TimeUnit.s ? '$hm:${_two(dt.second)}' : hm;
}
