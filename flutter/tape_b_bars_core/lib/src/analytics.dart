/// Volatility analysis (packages/core/src/analytics/{volatility,ruler,cone}.ts, ADR 0016): one EWMA σ
/// estimator from completed bars feeds both the σ ruler (retrospective) and the expected-move cone
/// (prospective, driftless lognormal).
library;

import 'dart:math' as math;
import 'dart:typed_data';

import 'calendar.dart';
import 'store.dart';
import 'timeframe.dart';
import 'types.dart';

class VolatilityOptions {
  const VolatilityOptions({this.lambda = 0.94, this.minSamples = 30});
  final double lambda;
  final int minSamples;
}

const VolatilityOptions defaultVolatilityOptions = VolatilityOptions();

class VolatilityEstimate {
  const VolatilityEstimate(this.slot, this.sigma, this.samples);
  final int slot;
  final double sigma;
  final int samples;
}

VolatilityEstimate estimateVolatility(ReferenceSeriesStore store, SlotCalendar calendar, int asOfSlot,
    [VolatilityOptions options = defaultVolatilityOptions, int? excludeFormingSlot]) {
  var variance = 0.0;
  var samples = 0;
  int? prevSlot;
  var prevClose = double.nan;
  var prevValid = false;
  for (var i = 0; i < store.length; i++) {
    final bar = store.at(i);
    if (bar == null) continue;
    final slot = calendar.slotOf(bar.t);
    if (slot > asOfSlot) break;
    if (excludeFormingSlot != null && slot == excludeFormingSlot) {
      prevValid = false;
      continue;
    }
    final close = bar.c;
    final closeValid = close.isFinite && close > 0;
    if (prevValid && closeValid && prevSlot != null && slot == prevSlot + 1) {
      final r = math.log(close / prevClose);
      final r2 = r * r;
      variance = samples == 0 ? r2 : options.lambda * variance + (1 - options.lambda) * r2;
      samples++;
    }
    prevSlot = slot;
    prevClose = close;
    prevValid = closeValid;
  }
  return VolatilityEstimate(asOfSlot, samples > 0 ? math.sqrt(variance) : double.nan, samples);
}

enum MeasureStatus { ok, insufficientData, zeroVolatility, sameSlot }

class MoveMeasurement {
  const MoveMeasurement({
    required this.status,
    required this.fromSlot,
    required this.toSlot,
    required this.fromPrice,
    required this.toPrice,
    required this.bars,
    required this.gapSlots,
    required this.change,
    required this.changePct,
    required this.logReturn,
    required this.sigmaPerBar,
    required this.zScore,
  });
  final MeasureStatus status;
  final int fromSlot, toSlot, bars, gapSlots;
  final double fromPrice, toPrice, change, changePct, logReturn, sigmaPerBar, zScore;
}

double _closeAtSlot(ReferenceSeriesStore store, SlotCalendar cal, int slot) {
  final t = cal.timeOf(slot);
  final exact = store.indexOf(t);
  if (exact >= 0) return store.at(exact)?.c ?? double.nan;
  final floor = store.floorIndex(t);
  return floor >= 0 ? (store.at(floor)?.c ?? double.nan) : double.nan;
}

MoveMeasurement measureMove(ReferenceSeriesStore store, SlotCalendar cal, num fromSlot, num toSlot,
    [VolatilityOptions options = defaultVolatilityOptions, int? excludeFormingSlot]) {
  final a = _jsRound(fromSlot), b = _jsRound(toSlot);
  final start = math.min(a, b), end = math.max(a, b);
  final bars = end - start;
  var gapSlots = 0;
  for (var k = start + 1; k <= end; k++) {
    if (store.indexOf(cal.timeOf(k)) == -1) gapSlots++;
  }
  final fromPrice = _closeAtSlot(store, cal, start), toPrice = _closeAtSlot(store, cal, end);
  final change = toPrice - fromPrice;
  final changePct = fromPrice.isFinite && fromPrice != 0 ? (change / fromPrice) * 100 : double.nan;
  final logReturn = fromPrice.isFinite && toPrice.isFinite && fromPrice > 0 && toPrice > 0 ? math.log(toPrice / fromPrice) : double.nan;
  MoveMeasurement out(MeasureStatus status, double sigma, double z) => MoveMeasurement(
      status: status,
      fromSlot: start,
      toSlot: end,
      fromPrice: fromPrice,
      toPrice: toPrice,
      bars: bars,
      gapSlots: gapSlots,
      change: change,
      changePct: changePct,
      logReturn: logReturn,
      sigmaPerBar: sigma,
      zScore: z);
  if (start == end) return out(MeasureStatus.sameSlot, double.nan, double.nan);
  final vol = estimateVolatility(store, cal, start, options, excludeFormingSlot);
  if (vol.samples < options.minSamples || !vol.sigma.isFinite) return out(MeasureStatus.insufficientData, double.nan, double.nan);
  if (vol.sigma == 0) return out(MeasureStatus.zeroVolatility, 0, double.nan);
  if (!logReturn.isFinite) return out(MeasureStatus.insufficientData, double.nan, double.nan);
  return out(MeasureStatus.ok, vol.sigma, logReturn / (vol.sigma * math.sqrt(bars)));
}

/// JavaScript Math.round (half toward +infinity) for slot snapping.
int _jsRound(num x) => (x + 0.5).floor();

// ---------- expected-move cone ----------

const List<int> coneBandKs = [1, 2];
const int defaultConeHorizon = 20;
const int maxConeHorizon = 500;

int clampConeHorizon(num? h) => h == null || !h.isFinite ? defaultConeHorizon : h.round().clamp(2, maxConeHorizon);

double bandPrice(double origin, double sigma, int k, int n, int side) => origin * math.exp(side * k * sigma * math.sqrt(n));

class ConeBand {
  const ConeBand(this.k, this.points);
  final int k;

  /// Interleaved [slot, upper, lower] for n = 0..horizon.
  final Float64List points;
}

class ExpectedMoveCone {
  const ExpectedMoveCone({required this.originSlot, required this.originPrice, required this.pinnedAt, required this.sigmaPerBar, required this.bands, required this.firstBreachSlot});
  final int originSlot;
  final double originPrice;
  final int pinnedAt;
  final double sigmaPerBar;
  final List<ConeBand> bands;
  final int? firstBreachSlot;
}

enum ConeStatus { ok, insufficientData, zeroVolatility }

class ConeProjection {
  const ConeProjection(this.status, this.cone, this.samples);
  final ConeStatus status;
  final ExpectedMoveCone? cone;
  final int samples;
}

final Expando<Map<String, ConeProjection>> _coneMemo = Expando();

ConeProjection projectCone(ReferenceSeriesStore store, SlotCalendar cal, Timeframe tf, int originSlot, int horizon,
    [VolatilityOptions options = defaultVolatilityOptions, int? excludeFormingSlot]) {
  final h = horizon.clamp(1, maxConeHorizon);
  final key = '${cal.id}|$originSlot|$h|${excludeFormingSlot ?? ''}|${options.lambda}|${options.minSamples}|${store.revision}';
  final memo = _coneMemo[store] ??= {};
  final hit = memo[key];
  if (hit != null) return hit;
  final result = _computeCone(store, cal, tf, originSlot, h, options, excludeFormingSlot);
  if (memo.length >= 4) memo.remove(memo.keys.first);
  memo[key] = result;
  return result;
}

ConeProjection _computeCone(ReferenceSeriesStore store, SlotCalendar cal, Timeframe tf, int originSlot, int horizon,
    VolatilityOptions options, int? excludeFormingSlot) {
  final originIdx = store.indexOf(cal.timeOf(originSlot));
  final origin = originIdx >= 0 ? store.at(originIdx) : null;
  if (origin == null || !(origin.c > 0)) return const ConeProjection(ConeStatus.insufficientData, null, 0);
  final vol = estimateVolatility(store, cal, originSlot, options, excludeFormingSlot);
  if (vol.samples < options.minSamples || !vol.sigma.isFinite) return ConeProjection(ConeStatus.insufficientData, null, vol.samples);
  if (vol.sigma == 0) return ConeProjection(ConeStatus.zeroVolatility, null, vol.samples);
  final p = origin.c, sigma = vol.sigma;
  final bands = [
    for (final k in coneBandKs)
      ConeBand(k, Float64List((horizon + 1) * 3)..setAll(0, [
        for (var n = 0; n <= horizon; n++) ...[(originSlot + n).toDouble(), bandPrice(p, sigma, k, n, 1), bandPrice(p, sigma, k, n, -1)],
      ])),
  ];
  final outerK = coneBandKs.last;
  int? breach;
  for (var i = originIdx + 1; i < store.length; i++) {
    final bar = store.at(i)!;
    final slot = cal.slotOf(bar.t);
    final n = slot - originSlot;
    if (n > horizon) break;
    if (slot == excludeFormingSlot) continue;
    if (bar.c > bandPrice(p, sigma, outerK, n, 1) || bar.c < bandPrice(p, sigma, outerK, n, -1)) {
      breach = slot;
      break;
    }
  }
  return ConeProjection(
      ConeStatus.ok,
      ExpectedMoveCone(
          originSlot: originSlot, originPrice: p, pinnedAt: bucketEnd(origin.t, tf) * 1000, sigmaPerBar: sigma, bands: bands, firstBreachSlot: breach),
      vol.samples);
}

/// The ruler's forming-bar rule: a last bar without a final is treated as forming and never feeds σ.
int? formingSlotOf(ReferenceSeriesStore store, SlotCalendar cal) {
  final last = store.last();
  return last != null && (last.flags & BarFlag.finalBar) == 0 ? cal.slotOf(last.t) : null;
}

/// Origin of the live cone: a pinned bar, else the last completed bar (re-anchors once per bar).
int? liveConeOrigin(ReferenceSeriesStore store, SlotCalendar cal, Timeframe tf, [int? anchorTime]) {
  if (anchorTime != null) {
    final t = alignTime(anchorTime, tf);
    return store.indexOf(t) >= 0 ? cal.slotOf(t) : null;
  }
  final n = store.length;
  if (n == 0) return null;
  final last = store.at(n - 1)!;
  if ((last.flags & BarFlag.finalBar) != 0) return cal.slotOf(last.t);
  final prev = n >= 2 ? store.at(n - 2) : null;
  return prev == null ? null : cal.slotOf(prev.t);
}
