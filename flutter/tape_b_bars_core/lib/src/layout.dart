/// Chart layout and price-axis width hysteresis (packages/core/src/scene/layout.ts).
library;

import 'dart:math' as math;

class Rect {
  const Rect(this.x, this.y, this.w, this.h);
  final double x, y, w, h;
}

class ChartLayout {
  const ChartLayout({required this.width, required this.height, required this.plot, required this.priceAxis, required this.timeAxis, this.volumePane});
  final double width, height;
  final Rect plot, priceAxis, timeAxis;
  final Rect? volumePane;
}

/// Axis width grows immediately and shrinks only after a stable period: ticks never jitter the layout.
class AxisWidthHysteresis {
  AxisWidthHysteresis([this._current = 60, this._shrinkDelayMs = 2000]) : _initial = _current;
  final double _initial;
  final int _shrinkDelayMs;
  double _current;
  int? _shrinkStartMs;

  double get currentWidth => _current;

  double update(double required, int nowMs) {
    if (!required.isFinite || required < 0) return _current;
    if (required > _current) {
      _current = required;
      _shrinkStartMs = null;
      return _current;
    }
    if (required >= _current) {
      _shrinkStartMs = null;
      return _current;
    }
    final start = _shrinkStartMs;
    if (start == null || nowMs < start) {
      _shrinkStartMs = nowMs;
      return _current;
    }
    if (nowMs - start >= _shrinkDelayMs) {
      _current = required;
      _shrinkStartMs = null;
    }
    return _current;
  }

  void reset([double? width]) {
    _current = width != null && width.isFinite && width > 0 ? width : _initial;
    _shrinkStartMs = null;
  }
}

ChartLayout computeLayout(double width, double height, double priceAxisWidth, bool hasVolume) {
  final totalW = width.isFinite && width > 0 ? width : 0.0;
  final totalH = height.isFinite && height > 0 ? height : 0.0;
  final maxAxisW = math.max(0, (totalW * 35 / 100).floor()).toDouble();
  final minAxisW = math.min(48.0, maxAxisW);
  final rawAxisW = priceAxisWidth.isFinite ? priceAxisWidth.ceilToDouble() : 60.0;
  final axisW = rawAxisW.clamp(minAxisW, maxAxisW).toDouble();
  final timeH = totalH >= 48 ? 24.0 : math.min(24, (totalH * 0.25).floor()).toDouble();
  final plotW = math.max(0.0, totalW - axisW);
  final availH = math.max(0.0, totalH - timeH);
  var volumeH = 0.0;
  if (hasVolume && availH > 0) {
    volumeH = availH >= 48 ? math.min(availH - 24, math.max(12, (availH * 0.18).roundToDouble())) : math.max(1, (availH * 0.18).floorToDouble());
  }
  final plotH = math.max(0.0, availH - volumeH);
  return ChartLayout(
    width: totalW,
    height: totalH,
    plot: Rect(0, 0, plotW, plotH),
    priceAxis: Rect(plotW, 0, axisW, plotH),
    timeAxis: Rect(0, availH, plotW, timeH),
    volumePane: hasVolume ? Rect(0, plotH, plotW, volumeH) : null,
  );
}
