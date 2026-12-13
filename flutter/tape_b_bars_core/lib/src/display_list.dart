/// The renderer contract (packages/core/src/scene/display_list.ts, ADR 0001): primitives in logical px.
/// Each host paints them: Canvas2D on the web, a CustomPainter in Flutter. JSON codec included so a
/// scene built by the TypeScript engine can be painted by Flutter (cross-language parity tests).
library;

import 'dart:typed_data';

/// CSS-style colour strings ("#rrggbb" or "rgba(r,g,b,a)"); hosts parse and cache.
typedef Color = String;

class FontSpec {
  const FontSpec({required this.family, required this.size, required this.weight});
  final String family;
  final double size;
  final int weight;

  FontSpec copyWith({double? size, int? weight}) => FontSpec(family: family, size: size ?? this.size, weight: weight ?? this.weight);

  Map<String, Object> toJson() => {'family': family, 'size': size, 'weight': weight};
  static FontSpec fromJson(Map<String, Object?> j) =>
      FontSpec(family: j['family']! as String, size: (j['size']! as num).toDouble(), weight: (j['weight']! as num).toInt());
}

abstract interface class TextMeasurer {
  double measure(String text, FontSpec font);
}

enum TextAlign { left, center, right }

enum TextBaseline { top, middle, bottom }

sealed class Primitive {
  const Primitive();
  Map<String, Object?> toJson();

  static Primitive fromJson(Map<String, Object?> j) {
    double d(String k) => (j[k]! as num).toDouble();
    Float64List f64(String k) => Float64List.fromList([for (final v in j[k]! as List<Object?>) (v! as num).toDouble()]);
    List<double>? dash() => (j['dash'] as List<Object?>?)?.map((v) => (v! as num).toDouble()).toList();
    return switch (j['op']) {
      'rect' => RectOp(d('x'), d('y'), d('w'), d('h'), j['fill']! as String),
      'line' => LineOp(d('x1'), d('y1'), d('x2'), d('y2'), j['stroke']! as String, d('width'), dash: dash()),
      'polyline' => PolylineOp(f64('points'), j['stroke']! as String, d('width'), dash: dash()),
      'area' => AreaOp(f64('upper'), f64('lower'), j['fill']! as String, fadeTo: j['fadeTo'] as String?),
      'candles' => CandlesOp(
          x: f64('x'),
          open: f64('open'),
          high: f64('high'),
          low: f64('low'),
          close: f64('close'),
          bodyWidth: d('bodyWidth'),
          up: j['up']! as String,
          down: j['down']! as String,
          wickUp: j['wickUp']! as String,
          wickDown: j['wickDown']! as String,
          hollowUp: j['hollowUp'] == true),
      'hatch' => HatchOp(d('x'), d('y'), d('w'), d('h'), j['stroke']! as String, d('spacing')),
      'text' => TextOp(
          x: d('x'),
          y: d('y'),
          text: j['text']! as String,
          fill: j['fill']! as String,
          font: FontSpec.fromJson((j['font']! as Map).cast<String, Object?>()),
          align: TextAlign.values.byName(j['align']! as String),
          baseline: TextBaseline.values.byName(j['baseline']! as String),
          background: j['background'] as String?),
      'clip' => ClipOp(d('x'), d('y'), d('w'), d('h')),
      'unclip' => const UnclipOp(),
      _ => throw FormatException('unknown primitive op ${j['op']}'),
    };
  }
}

class RectOp extends Primitive {
  const RectOp(this.x, this.y, this.w, this.h, this.fill);
  final double x, y, w, h;
  final Color fill;
  @override
  Map<String, Object?> toJson() => {'op': 'rect', 'x': x, 'y': y, 'w': w, 'h': h, 'fill': fill};
}

class LineOp extends Primitive {
  const LineOp(this.x1, this.y1, this.x2, this.y2, this.stroke, this.width, {this.dash});
  final double x1, y1, x2, y2, width;
  final Color stroke;
  final List<double>? dash;
  @override
  Map<String, Object?> toJson() =>
      {'op': 'line', 'x1': x1, 'y1': y1, 'x2': x2, 'y2': y2, 'stroke': stroke, 'width': width, if (dash != null) 'dash': dash};
}

class PolylineOp extends Primitive {
  const PolylineOp(this.points, this.stroke, this.width, {this.dash});
  final Float64List points;
  final Color stroke;
  final double width;
  final List<double>? dash;
  @override
  Map<String, Object?> toJson() => {'op': 'polyline', 'points': points.toList(), 'stroke': stroke, 'width': width, if (dash != null) 'dash': dash};
}

class AreaOp extends Primitive {
  const AreaOp(this.upper, this.lower, this.fill, {this.fadeTo});
  final Float64List upper, lower;
  final Color fill;
  final Color? fadeTo;
  @override
  Map<String, Object?> toJson() =>
      {'op': 'area', 'upper': upper.toList(), 'lower': lower.toList(), 'fill': fill, if (fadeTo != null) 'fadeTo': fadeTo};
}

class CandlesOp extends Primitive {
  const CandlesOp({
    required this.x,
    required this.open,
    required this.high,
    required this.low,
    required this.close,
    required this.bodyWidth,
    required this.up,
    required this.down,
    required this.wickUp,
    required this.wickDown,
    this.hollowUp = false,
  });
  final Float64List x, open, high, low, close;
  final double bodyWidth;
  final Color up, down, wickUp, wickDown;
  final bool hollowUp;
  @override
  Map<String, Object?> toJson() => {
        'op': 'candles',
        'x': x.toList(),
        'open': open.toList(),
        'high': high.toList(),
        'low': low.toList(),
        'close': close.toList(),
        'bodyWidth': bodyWidth,
        'up': up,
        'down': down,
        'wickUp': wickUp,
        'wickDown': wickDown,
        if (hollowUp) 'hollowUp': true,
      };
}

class HatchOp extends Primitive {
  const HatchOp(this.x, this.y, this.w, this.h, this.stroke, this.spacing);
  final double x, y, w, h, spacing;
  final Color stroke;
  @override
  Map<String, Object?> toJson() => {'op': 'hatch', 'x': x, 'y': y, 'w': w, 'h': h, 'stroke': stroke, 'spacing': spacing};
}

class TextOp extends Primitive {
  const TextOp({
    required this.x,
    required this.y,
    required this.text,
    required this.fill,
    required this.font,
    required this.align,
    required this.baseline,
    this.background,
  });
  final double x, y;
  final String text;
  final Color fill;
  final FontSpec font;
  final TextAlign align;
  final TextBaseline baseline;
  final Color? background;
  @override
  Map<String, Object?> toJson() => {
        'op': 'text',
        'x': x,
        'y': y,
        'text': text,
        'fill': fill,
        'font': font.toJson(),
        'align': align.name,
        'baseline': baseline.name,
        if (background != null) 'background': background,
      };
}

class ClipOp extends Primitive {
  const ClipOp(this.x, this.y, this.w, this.h);
  final double x, y, w, h;
  @override
  Map<String, Object?> toJson() => {'op': 'clip', 'x': x, 'y': y, 'w': w, 'h': h};
}

class UnclipOp extends Primitive {
  const UnclipOp();
  @override
  Map<String, Object?> toJson() => {'op': 'unclip'};
}

class Scene {
  const Scene({required this.width, required this.height, required this.base, required this.overlay});
  final double width, height;
  final List<Primitive> base;
  final List<Primitive> overlay;

  Map<String, Object?> toJson() => {
        'width': width,
        'height': height,
        'layers': {'base': [for (final p in base) p.toJson()], 'overlay': [for (final p in overlay) p.toJson()]},
      };

  static Scene fromJson(Map<String, Object?> j) {
    final layers = (j['layers']! as Map).cast<String, Object?>();
    List<Primitive> layer(String k) =>
        [for (final p in (layers[k] as List<Object?>? ?? const [])) Primitive.fromJson((p! as Map).cast<String, Object?>())];
    return Scene(width: (j['width']! as num).toDouble(), height: (j['height']! as num).toDouble(), base: layer('base'), overlay: layer('overlay'));
  }
}
