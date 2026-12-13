import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:tape_b_bars_core/tape_b_bars_core.dart' as core;

import 'text_measurer.dart';

final Map<String, Color> _colorCache = {};
final RegExp _rgba = RegExp(r'^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$');

/// Parse the core's CSS-style colour strings once ("#rrggbb", "#rgb", "rgba(r,g,b,a)").
Color parseColor(String css) => _colorCache.putIfAbsent(css, () {
      final s = css.trim();
      if (s.startsWith('#')) {
        var hex = s.substring(1);
        if (hex.length == 3) hex = hex.split('').map((c) => '$c$c').join();
        return Color(0xff000000 | int.parse(hex.substring(0, 6), radix: 16));
      }
      final m = _rgba.firstMatch(s.replaceAll(' ', ''));
      if (m == null) return const Color(0xffff00ff);
      final a = m.group(4) == null ? 1.0 : double.parse(m.group(4)!);
      return Color.fromARGB((a * 255).round(), double.parse(m.group(1)!).round(), double.parse(m.group(2)!).round(), double.parse(m.group(3)!).round());
    });

/// `(floor(c * dpr) + 0.5) / dpr`: 1-device-pixel strokes land on pixel centres (same rule as the web).
double snapHalf(double c, double dpr) => ((c * dpr).floorToDouble() + 0.5) / dpr;

/// Paints one display-list layer. ~200 lines, the same size as the Canvas2D painter, as the porting
/// guide promised: every primitive maps to one or two Canvas calls.
void paintPrimitives(Canvas canvas, List<core.Primitive> layer, double dpr) {
  var depth = 0;
  for (final p in layer) {
    switch (p) {
      case core.RectOp(:final x, :final y, :final w, :final h, :final fill):
        canvas.drawRect(Rect.fromLTWH(x, y, w, h), Paint()..color = parseColor(fill));
      case core.LineOp(:final x1, :final y1, :final x2, :final y2, :final stroke, :final width, :final dash):
        final snap = width <= 1.25;
        final ax = snap && x1 == x2 ? snapHalf(x1, dpr) : x1;
        final bx = snap && x1 == x2 ? ax : x2;
        final ay = snap && y1 == y2 ? snapHalf(y1, dpr) : y1;
        final by = snap && y1 == y2 ? ay : y2;
        final paint = Paint()
          ..color = parseColor(stroke)
          ..strokeWidth = width
          ..style = PaintingStyle.stroke;
        _strokePath(canvas, Path()..moveTo(ax, ay)..lineTo(bx, by), paint, dash);
      case core.PolylineOp(:final points, :final stroke, :final width, :final dash):
        if (points.length < 4) break;
        final path = Path()..moveTo(points[0], points[1]);
        for (var k = 2; k + 1 < points.length; k += 2) {
          path.lineTo(points[k], points[k + 1]);
        }
        _strokePath(
            canvas,
            path,
            Paint()
              ..color = parseColor(stroke)
              ..strokeWidth = width
              ..style = PaintingStyle.stroke
              ..strokeJoin = StrokeJoin.round,
            dash);
      case core.AreaOp(:final upper, :final lower, :final fill, :final fadeTo):
        if (upper.length < 4 || lower.length < 4) break;
        final path = Path()..moveTo(upper[0], upper[1]);
        for (var k = 2; k + 1 < upper.length; k += 2) {
          path.lineTo(upper[k], upper[k + 1]);
        }
        for (var k = lower.length - 2; k >= 0; k -= 2) {
          path.lineTo(lower[k], lower[k + 1]);
        }
        path.close();
        final paint = Paint()..color = parseColor(fill);
        if (fadeTo != null) {
          final x0 = upper[0] < lower[0] ? upper[0] : lower[0];
          final x1 = upper[upper.length - 2] > lower[lower.length - 2] ? upper[upper.length - 2] : lower[lower.length - 2];
          if (x1 > x0) paint.shader = ui.Gradient.linear(Offset(x0, 0), Offset(x1, 0), [parseColor(fill), parseColor(fadeTo)]);
        }
        canvas.drawPath(path, paint);
      case core.CandlesOp():
        _candles(canvas, p, dpr);
      case core.HatchOp(:final x, :final y, :final w, :final h, :final stroke, :final spacing):
        canvas.save();
        canvas.clipRect(Rect.fromLTWH(x, y, w, h));
        final paint = Paint()
          ..color = parseColor(stroke)
          ..strokeWidth = 1;
        final step = spacing < 3 ? 3.0 : spacing;
        for (var d = -h; d < w + h; d += step) {
          final sx = snapHalf(x + d, dpr);
          canvas.drawLine(Offset(sx, y + h), Offset(sx + h, y), paint);
        }
        canvas.restore();
      case core.TextOp():
        _text(canvas, p);
      case core.ClipOp(:final x, :final y, :final w, :final h):
        canvas.save();
        depth++;
        canvas.clipRect(Rect.fromLTWH(x, y, w, h));
      case core.UnclipOp():
        if (depth > 0) {
          depth--;
          canvas.restore();
        }
    }
  }
  while (depth-- > 0) {
    canvas.restore();
  }
}

void _strokePath(Canvas canvas, Path path, Paint paint, List<double>? dash) {
  if (dash == null || dash.isEmpty) {
    canvas.drawPath(path, paint);
    return;
  }
  final dashed = Path();
  for (final metric in path.computeMetrics()) {
    var dist = 0.0, i = 0;
    while (dist < metric.length) {
      final len = dash[i % dash.length];
      if (i.isEven) dashed.addPath(metric.extractPath(dist, dist + len), Offset.zero);
      dist += len;
      i++;
    }
  }
  canvas.drawPath(dashed, paint);
}

void _candles(Canvas canvas, core.CandlesOp p, double dpr) {
  final n = p.x.length;
  final half = p.bodyWidth * 0.5;
  final bw = (p.bodyWidth * dpr).roundToDouble() / dpr;
  final bodyW = bw < 1 / dpr ? 1 / dpr : bw;
  final upWick = Paint()
    ..color = parseColor(p.wickUp)
    ..strokeWidth = 1;
  final downWick = Paint()
    ..color = parseColor(p.wickDown)
    ..strokeWidth = 1;
  final upBody = Paint()..color = parseColor(p.up);
  final downBody = Paint()..color = parseColor(p.down);
  final strokeW = (p.bodyWidth * 0.25).clamp(1.0, 1.5);
  final hollowPaint = Paint()
    ..color = parseColor(p.up)
    ..style = PaintingStyle.stroke
    ..strokeWidth = strokeW;
  for (var i = 0; i < n; i++) {
    final o = p.open[i], c = p.close[i];
    final up = c <= o; // y grows downward: a rising candle closes above (smaller y) its open
    final wx = snapHalf(p.x[i], dpr);
    final top = o < c ? o : c;
    final bot = o < c ? c : o;
    if (up && p.hollowUp) {
      if (p.high[i] < top) canvas.drawLine(Offset(wx, p.high[i]), Offset(wx, top), upWick);
      if (p.low[i] > bot) canvas.drawLine(Offset(wx, bot), Offset(wx, p.low[i]), upWick);
    } else {
      canvas.drawLine(Offset(wx, p.high[i]), Offset(wx, p.low[i]), up ? upWick : downWick);
    }
    final bx = ((p.x[i] - half) * dpr).roundToDouble() / dpr;
    final bh = (c - o).abs() < 1 ? 1.0 : (c - o).abs();
    final rect = Rect.fromLTWH(bx, top, bodyW, bh);
    if (up && p.hollowUp) {
      canvas.drawRect(rect.deflate(strokeW / 2), hollowPaint);
    } else {
      canvas.drawRect(rect, up ? upBody : downBody);
    }
  }
}

void _text(Canvas canvas, core.TextOp p) {
  final tp = TextPainter(
    text: TextSpan(text: p.text, style: FlutterTextMeasurer.styleFor(p.font, parseColor(p.fill))),
    textDirection: TextDirection.ltr,
  )..layout();
  final w = tp.width, h = tp.height;
  final x = switch (p.align) { core.TextAlign.left => p.x, core.TextAlign.center => p.x - w / 2, core.TextAlign.right => p.x - w };
  final y = switch (p.baseline) { core.TextBaseline.top => p.y, core.TextBaseline.middle => p.y - h / 2, core.TextBaseline.bottom => p.y - h };
  if (p.background != null) {
    // Same pill geometry as the web painter: 5 px horizontal and 2 px vertical padding.
    const padX = 5.0, padY = 2.0;
    final boxH = p.font.size + padY * 2;
    final boxY = switch (p.baseline) { core.TextBaseline.top => p.y - padY, core.TextBaseline.middle => p.y - boxH / 2, core.TextBaseline.bottom => p.y - boxH + padY };
    canvas.drawRect(Rect.fromLTWH(x - padX, boxY, w + padX * 2, boxH), Paint()..color = parseColor(p.background!));
  }
  tp.paint(canvas, Offset(x, y));
  tp.dispose();
}

/// A CustomPainter for one layer of a core Scene.
class DisplayListPainter extends CustomPainter {
  DisplayListPainter(this.layer, {required this.dpr, super.repaint});
  final List<core.Primitive> Function() layer;
  final double dpr;

  @override
  void paint(Canvas canvas, Size size) => paintPrimitives(canvas, layer(), dpr);

  @override
  bool shouldRepaint(DisplayListPainter oldDelegate) => true;
}
