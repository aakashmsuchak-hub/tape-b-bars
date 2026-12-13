import 'package:flutter/painting.dart' as ui;
import 'package:tape_b_bars_core/tape_b_bars_core.dart';

/// Measures with Flutter's own text layout, cached by (font, text), like the web host's canvas measurer.
class FlutterTextMeasurer implements TextMeasurer {
  final Map<String, double> _cache = {};

  static ui.TextStyle styleFor(FontSpec font, ui.Color color) => ui.TextStyle(
        fontFamily: font.family.isEmpty ? null : font.family,
        fontSize: font.size,
        fontWeight: ui.FontWeight.values[((font.weight ~/ 100) - 1).clamp(0, 8)],
        color: color,
        fontFeatures: const [ui.FontFeature.tabularFigures()],
      );

  @override
  double measure(String text, FontSpec font) {
    final key = '${font.family}|${font.size}|${font.weight}|$text';
    return _cache.putIfAbsent(key, () {
      if (_cache.length > 2000) _cache.clear();
      final tp = ui.TextPainter(text: ui.TextSpan(text: text, style: styleFor(font, const ui.Color(0xff000000))), textDirection: ui.TextDirection.ltr)
        ..layout();
      final w = tp.width;
      tp.dispose();
      return w;
    });
  }
}
