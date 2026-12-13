/// Viewport state, intents and the pure reducer (packages/core/src/state/*.ts). Hosts translate input
/// (DOM events on the web, GestureDetector callbacks in Flutter) into the same Intents.
library;

import 'dart:math' as math;

import 'calendar.dart';
import 'scales.dart';
import 'util.dart';

const double minBarSpacing = 2;
const double maxBarSpacing = 80;
const double defaultBarSpacing = 10;
const double defaultRightOffset = 5;
const double _flingFrictionPerMs = 0.005;
const double _flingStopVx = 0.01;

class PriceRange {
  const PriceRange(this.min, this.max);
  final double min, max;
  @override
  bool operator ==(Object other) => other is PriceRange && other.min == min && other.max == max;
  @override
  int get hashCode => Object.hash(min, max);
}

class ViewportState {
  const ViewportState({
    required this.rightSlot,
    required this.barSpacing,
    required this.followLive,
    required this.rightOffsetSlots,
    required this.priceMode,
    required this.priceRange,
  });
  final double rightSlot, barSpacing, rightOffsetSlots;
  final bool followLive;
  final PriceScaleMode priceMode;
  final PriceRange? priceRange;

  ViewportState copyWith({
    double? rightSlot,
    double? barSpacing,
    bool? followLive,
    double? rightOffsetSlots,
    PriceScaleMode? priceMode,
    PriceRange? Function()? priceRange,
  }) =>
      ViewportState(
        rightSlot: rightSlot ?? this.rightSlot,
        barSpacing: barSpacing ?? this.barSpacing,
        followLive: followLive ?? this.followLive,
        rightOffsetSlots: rightOffsetSlots ?? this.rightOffsetSlots,
        priceMode: priceMode ?? this.priceMode,
        priceRange: priceRange != null ? priceRange() : this.priceRange,
      );
}

/// Platform-neutral input. Coordinates are logical px relative to the plot's top-left.
sealed class Intent {
  const Intent();
}

class PanBy extends Intent {
  const PanBy(this.dx, this.dy);
  final double dx, dy;
}

class ZoomAt extends Intent {
  const ZoomAt(this.x, this.factor);
  final double x, factor;
}

class Fling extends Intent {
  const Fling(this.vx);
  final double vx;
}

class StopMotion extends Intent {
  const StopMotion();
}

class ScalePrice extends Intent {
  const ScalePrice(this.factor);
  final double factor;
}

class ResetPrice extends Intent {
  const ResetPrice();
}

class GoLive extends Intent {
  const GoLive();
}

class FitAll extends Intent {
  const FitAll();
}

class SetPriceMode extends Intent {
  const SetPriceMode(this.mode);
  final PriceScaleMode mode;
}

class Hover extends Intent {
  const Hover(this.x, this.y);
  final double x, y;
}

class HoverEnd extends Intent {
  const HoverEnd();
}

class Resize extends Intent {
  const Resize(this.width, this.height);
  final double width, height;
}

/// Decode the JSON form used by the conformance fixtures ({"kind": "zoomAt", ...}).
Intent intentFromJson(Map<String, Object?> j) {
  double d(String k) => (j[k]! as num).toDouble();
  return switch (j['kind']) {
    'panBy' => PanBy(d('dx'), d('dy')),
    'zoomAt' => ZoomAt(d('x'), d('factor')),
    'fling' => Fling(d('vx')),
    'stopMotion' => const StopMotion(),
    'scalePrice' => ScalePrice(d('factor')),
    'resetPrice' => const ResetPrice(),
    'goLive' => const GoLive(),
    'fitAll' => const FitAll(),
    'setPriceMode' => SetPriceMode(PriceScaleMode.values.byName(j['mode']! as String)),
    'hover' => Hover(d('x'), d('y')),
    'hoverEnd' => const HoverEnd(),
    'resize' => Resize(d('width'), d('height')),
    _ => throw FormatException('unknown intent ${j['kind']}'),
  };
}

class ViewportContext {
  const ViewportContext({
    required this.width,
    required this.height,
    required this.firstDataSlot,
    required this.lastDataSlot,
    required this.minPrice,
    required this.maxPrice,
    this.currentPriceRange,
  });
  final double width, height, firstDataSlot, lastDataSlot, minPrice, maxPrice;
  final PriceRange? currentPriceRange;
}

ViewportState createInitialViewport(double lastDataSlot, {double? barSpacing, double? rightOffsetSlots, bool? followLive, double? rightSlot, PriceScaleMode? priceMode, PriceRange? priceRange}) {
  final spacing = clampDouble(barSpacing != null && barSpacing.isFinite ? barSpacing : defaultBarSpacing, minBarSpacing, maxBarSpacing);
  final offset = rightOffsetSlots != null && rightOffsetSlots.isFinite ? rightOffsetSlots : defaultRightOffset;
  return ViewportState(
    rightSlot: cleanZero(rightSlot != null && rightSlot.isFinite ? rightSlot : lastDataSlot + offset),
    barSpacing: spacing,
    followLive: followLive ?? true,
    rightOffsetSlots: offset,
    priceMode: priceMode ?? PriceScaleMode.linear,
    priceRange: priceRange,
  );
}

ViewportState reduceViewport(ViewportState state, Intent intent, ViewportContext ctx) {
  switch (intent) {
    case PanBy(:final dx, :final dy):
      if (!dx.isFinite || !dy.isFinite) return state;
      final newRight = cleanZero(state.rightSlot - dx / state.barSpacing);
      final follow = state.followLive && newRight >= ctx.lastDataSlot + state.rightOffsetSlots - 0.5;
      var range = state.priceRange;
      if (dy != 0 && range != null && ctx.height.isFinite && ctx.height > 0) {
        if (state.priceMode == PriceScaleMode.log && range.min > 0 && range.max > range.min) {
          final ratio = math.pow(range.max / range.min, dy / ctx.height).toDouble();
          range = PriceRange(range.min * ratio, range.max * ratio);
        } else if (range.max > range.min) {
          final dPrice = (dy / ctx.height) * (range.max - range.min);
          range = PriceRange(range.min + dPrice, range.max + dPrice);
        }
      }
      final r = range;
      return state.copyWith(rightSlot: newRight, followLive: follow, priceRange: () => r);
    case ZoomAt(:final x, :final factor):
      if (!x.isFinite || !factor.isFinite || factor <= 0) return state;
      final spacing = clampDouble(state.barSpacing * factor, minBarSpacing, maxBarSpacing);
      if (spacing == state.barSpacing) return state;
      final anchor = state.rightSlot - (ctx.width - x) / state.barSpacing;
      return state.copyWith(barSpacing: spacing, rightSlot: cleanZero(anchor + (ctx.width - x) / spacing));
    case ScalePrice(:final factor):
      if (!factor.isFinite || factor <= 0) return state;
      final fallback = ctx.minPrice.isFinite && ctx.maxPrice.isFinite && ctx.maxPrice > ctx.minPrice ? PriceRange(ctx.minPrice, ctx.maxPrice) : null;
      final base = state.priceRange ?? ctx.currentPriceRange ?? fallback;
      if (base == null || base.max <= base.min) return state;
      if (state.priceMode == PriceScaleMode.log && base.min > 0) {
        final logMin = math.log(base.min), logMax = math.log(base.max);
        final mid = (logMin + logMax) / 2;
        final half = math.max(1e-9, (logMax - logMin) / 2 / factor);
        return state.copyWith(priceRange: () => PriceRange(math.exp(mid - half), math.exp(mid + half)));
      }
      final mid = (base.min + base.max) / 2;
      final half = math.max(1e-9, (base.max - base.min) / 2 / factor);
      return state.copyWith(priceRange: () => PriceRange(mid - half, mid + half));
    case ResetPrice():
      return state.priceRange == null ? state : state.copyWith(priceRange: () => null);
    case GoLive():
      return state.copyWith(followLive: true, rightSlot: cleanZero(ctx.lastDataSlot + state.rightOffsetSlots));
    case FitAll():
      if (!ctx.width.isFinite || ctx.width <= 0 || ctx.lastDataSlot < ctx.firstDataSlot) {
        return state.priceRange == null ? state : state.copyWith(priceRange: () => null);
      }
      final count = ctx.lastDataSlot - ctx.firstDataSlot + 1;
      final pad = math.max(0.5, count * 0.02);
      return state.copyWith(
        barSpacing: clampDouble(ctx.width / (count + 2 * pad), minBarSpacing, maxBarSpacing),
        rightSlot: cleanZero(ctx.lastDataSlot + 0.5 + pad),
        followLive: false,
        priceRange: () => null,
      );
    case SetPriceMode(:final mode):
      return state.copyWith(priceMode: mode, priceRange: () => null);
    case Resize() || Hover() || HoverEnd() || Fling() || StopMotion():
      return state;
  }
}

ViewportState advanceFollowLive(ViewportState state, double newLastDataSlot) =>
    !state.followLive || !newLastDataSlot.isFinite ? state : state.copyWith(rightSlot: cleanZero(newLastDataSlot + state.rightOffsetSlots));

ViewportState anchorSwitchViewport(ViewportState state, SlotCalendar fromCal, SlotCalendar toCal, int anchorTimeSec, double anchorX, double width) {
  final baseSlot = toCal.slotAtOrAfter(anchorTimeSec);
  var best = baseSlot;
  var bestDist = (toCal.timeOf(baseSlot) - anchorTimeSec).abs();
  for (final cand in [baseSlot - 1, baseSlot + 1]) {
    final dist = (toCal.timeOf(cand) - anchorTimeSec).abs();
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return state.copyWith(rightSlot: cleanZero(best + (width - anchorX) / state.barSpacing));
}

({ViewportState state, double nextVx, bool active}) stepFling(ViewportState state, double vx, double dtMs) {
  if (!vx.isFinite || !dtMs.isFinite || dtMs <= 0 || vx.abs() < _flingStopVx) return (state: state, nextVx: 0, active: false);
  final decay = math.exp(-_flingFrictionPerMs * dtMs);
  final dx = (vx * (1 - decay)) / _flingFrictionPerMs;
  final raw = vx * decay;
  final active = raw.abs() >= _flingStopVx;
  return (
    state: state.copyWith(rightSlot: cleanZero(state.rightSlot - dx / state.barSpacing), followLive: dx > 0 ? false : state.followLive),
    nextVx: active ? raw : 0.0,
    active: active,
  );
}

PriceRange computeAutoscale(PriceRange? prev, double dataMin, double dataMax, bool allowContract, [double paddingFrac = 0.08]) {
  if (!dataMin.isFinite || !dataMax.isFinite || dataMax < dataMin) return prev ?? const PriceRange(0, 1);
  final padFrac = paddingFrac.isFinite && paddingFrac >= 0 ? paddingFrac : 0.08;
  final span = dataMax - dataMin;
  final pad = span <= 0 ? math.max(dataMin.abs() * 0.01, 1e-6) : span * padFrac;
  final tMin = dataMin - pad, tMax = dataMax + pad;
  if (!allowContract && prev != null && prev.min.isFinite && prev.max.isFinite) {
    return PriceRange(math.min(prev.min, tMin), math.max(prev.max, tMax));
  }
  return PriceRange(tMin, tMax);
}
