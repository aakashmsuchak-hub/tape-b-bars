/// Time and price scales, formatting and tick generation (packages/core/src/scale/*.ts).
library;

import 'dart:math' as math;

import 'calendar.dart';
import 'display_list.dart';
import 'timeframe.dart';
import 'types.dart';
import 'util.dart';

enum PriceScaleMode { linear, log, percent }

class AxisTick {
  const AxisTick(this.pos, this.label, this.weight);
  final double pos;
  final String label;
  final int weight;
}

class TimeScale {
  TimeScale(this.calendar, double barSpacing, double rightSlot, double width)
      : barSpacing = barSpacing.isFinite && barSpacing > 0 ? barSpacing : 1,
        rightSlot = rightSlot.isFinite ? rightSlot : 0,
        width = width.isFinite && width >= 0 ? width : 0;
  final SlotCalendar calendar;
  final double barSpacing, rightSlot, width;

  double slotToX(num slot) => cleanZero(width - (rightSlot - slot) * barSpacing);
  double xToSlot(num x) => cleanZero(rightSlot - (width - x) / barSpacing);
  ({int from, int to}) visibleSlots() => (from: xToSlot(0).floor() - 1, to: xToSlot(width).ceil() + 1);
}

const double _logFloor = 1e-15;

class PriceScale {
  PriceScale._(this.mode, this.min, this.max, this.height, this.base, this._toY, this._toPrice);
  final PriceScaleMode mode;
  final double min, max, height, base;
  final double Function(double) _toY;
  final double Function(double) _toPrice;
  double priceToY(double price) => _toY(price);
  double yToPrice(double y) => _toPrice(y);

  factory PriceScale(double min, double max, double height, [PriceScaleMode mode = PriceScaleMode.linear, double? base]) {
    final h = height.isFinite && height > 0 ? height : 0.0;
    if (mode == PriceScaleMode.log) {
      final rawMin = min.isFinite ? math.max(_logFloor, min) : 1.0;
      final rawMax = max.isFinite ? math.max(_logFloor, max) : rawMin * 10;
      final lo = math.min(rawMin, rawMax), hi = math.max(rawMin, rawMax);
      final effMin = hi <= lo ? math.max(_logFloor, lo * 0.99) : lo;
      final effMax = hi <= lo ? math.max(effMin * 10, lo * 1.01) : hi;
      final logMin = math.log(effMin), logMax = math.log(effMax), span = logMax - logMin;
      final b = base != null && base.isFinite && base > 0 ? base : lo;
      return PriceScale._(mode, lo, hi, h, b, (p) => h == 0 ? 0.0 : cleanZero(h - ((math.log(math.max(_logFloor, p)) - logMin) / span) * h),
          (y) => h == 0 ? math.exp((logMin + logMax) / 2) : math.exp(logMin + ((h - y) / h) * span));
    }
    final rawMin = min.isFinite ? min : 0.0;
    final rawMax = max.isFinite ? max : rawMin + 1;
    final lo = math.min(rawMin, rawMax), hi = math.max(rawMin, rawMax);
    var effMin = lo, effMax = hi;
    if (effMax <= effMin) {
      final pad = math.max(lo.abs() * 0.01, 1e-6);
      effMin = lo - pad;
      effMax = lo + pad;
    }
    final span = effMax - effMin;
    final b = base != null && base.isFinite && base != 0 ? base : (lo != 0 ? lo : 1.0);
    return PriceScale._(mode, lo, hi, h, b, (p) => h == 0 ? 0.0 : cleanZero(h - ((p - effMin) / span) * h),
        (y) => h == 0 ? cleanZero((effMin + effMax) / 2) : cleanZero(effMin + ((h - y) / h) * span));
  }
}

final RegExp _thousands = RegExp(r'\B(?=(\d{3})+(?!\d))');
final RegExp _negZero = RegExp(r'^-0(?:\.0+)?$');

String formatPrice(double price, PriceFormat format, [PriceScaleMode mode = PriceScaleMode.linear, double? base]) {
  if (!price.isFinite) return '—';
  if (mode == PriceScaleMode.percent) {
    final ref = base != null && base.isFinite && base != 0 ? base : 1.0;
    final pct = ((price - ref) / ref.abs()) * 100;
    if (!pct.isFinite) return '—';
    final absFixed = pct.abs().toStringAsFixed(2);
    if (absFixed == '0.00') return '0.00%';
    return pct > 0 ? '+$absFixed%' : '-$absFixed%';
  }
  if (format.usd) {
    final parts = price.abs().toStringAsFixed(2).split('.');
    return '${price <= -0.005 ? '−\$' : '\$'}${parts[0].replaceAll(_thousands, ',')}.${parts[1]}';
  }
  final prec = format.precision.clamp(0, 20);
  final s = price.toStringAsFixed(prec);
  return _negZero.hasMatch(s) ? s.substring(1) : s;
}

bool _isMultipleOf(double step, double quantum) {
  if (!(quantum > 0) || !quantum.isFinite) return true;
  final ratio = step / quantum;
  return ratio >= 1 - 1e-9 && (ratio.roundToDouble() - ratio).abs() < 1e-6;
}

double _jsRound(double x) => (x + 0.5).floorToDouble();

double _chooseNiceStep(double rawStep, double minStep, double precQuantum) {
  final target = [rawStep, minStep, 1e-12].reduce(math.max);
  var exp = (math.log(target) / math.ln10).floor();
  for (var iter = 0; iter < 30; iter++) {
    final pow = math.pow(10, exp).toDouble();
    for (final m in const [1.0, 2.0, 2.5, 5.0]) {
      final cand = toPrecision12(m * pow);
      if (cand + 1e-15 < target) continue;
      if (!_isMultipleOf(cand, precQuantum)) continue;
      return cand;
    }
    exp += 1;
  }
  return target;
}

List<AxisTick> _filterCollisions(List<AxisTick> candidates, double minGapPx) {
  final sorted = [...candidates]..sort((a, b) => b.weight != a.weight ? b.weight - a.weight : a.pos.compareTo(b.pos));
  final accepted = <AxisTick>[];
  for (final c in sorted) {
    if (accepted.any((a) => (c.pos - a.pos).abs() < minGapPx)) continue;
    accepted.add(c);
  }
  accepted.sort((a, b) => a.pos.compareTo(b.pos));
  return accepted;
}

List<AxisTick> generatePriceTicks(PriceScale scale, PriceFormat format, TextMeasurer text, FontSpec font) {
  if (!scale.height.isFinite || scale.height <= 0 || !scale.min.isFinite || !scale.max.isFinite) return const [];
  final fontSize = font.size > 0 ? font.size : 11.0;
  final minGapPx = math.max(fontSize * 2, 20.0);
  final targetGapPx = math.max(fontSize * 3.5, 40.0);
  if (scale.max <= scale.min) {
    final pos = cleanZero(scale.priceToY(scale.min));
    if (pos < 0 || pos > scale.height) return const [];
    return [AxisTick(pos, formatPrice(scale.min, format, scale.mode, scale.base), 1)];
  }
  final maxTicks = math.max(2, (scale.height / targetGapPx).floor());
  final candidates = <AxisTick>[];
  void push(double price, int weight) {
    final raw = scale.priceToY(price);
    if (!raw.isFinite || raw < -1e-6 || raw > scale.height + 1e-6) return;
    candidates.add(AxisTick(cleanZero(raw.clamp(0.0, scale.height)), formatPrice(price, format, scale.mode, scale.base), weight));
  }

  if (scale.mode == PriceScaleMode.percent) {
    final ref = scale.base.isFinite && scale.base != 0 ? scale.base : 1.0;
    final absRef = ref.abs();
    final pctMin = ((scale.min - ref) / absRef) * 100, pctMax = ((scale.max - ref) / absRef) * 100;
    final step = _chooseNiceStep((pctMax - pctMin) / maxTicks, 0.01, 0.01);
    final iEnd = (pctMax / step + 1e-9).floor();
    for (var i = (pctMin / step - 1e-9).ceil(); i <= iEnd && candidates.length < 200; i++) {
      final pct = toPrecision12(i * step);
      push(ref + (pct / 100) * absRef, pct.abs() < 1e-9 ? 2 : 1);
    }
    return _filterCollisions(candidates, minGapPx);
  }
  if (scale.mode == PriceScaleMode.log && scale.max / math.max(_logFloor, scale.min) >= 2.2) {
    double log10(double v) => math.log(v) / math.ln10;
    final minExp = log10(math.max(_logFloor, scale.min)).floor();
    final maxExp = log10(math.max(_logFloor, scale.max)).ceil();
    final decades = maxExp - minExp + 1;
    if (decades > maxTicks * 2) {
      final expStep = math.max(1, (decades / maxTicks).ceil());
      for (var e = minExp; e <= maxExp; e += expStep) {
        push(math.pow(10, e).toDouble(), 2);
      }
    } else {
      final mults = decades > maxTicks ? const [1.0] : const [1.0, 2.0, 5.0];
      for (var e = minExp; e <= maxExp; e++) {
        final pow = math.pow(10, e).toDouble();
        for (final m in mults) {
          final p = toPrecision12(m * pow);
          if (p >= scale.min * (1 - 1e-9) && p <= scale.max * (1 + 1e-9)) push(p, m == 1 ? 2 : 1);
        }
      }
    }
    return _filterCollisions(candidates, minGapPx);
  }
  final prec = format.precision.clamp(0, 12);
  final precQuantum = math.pow(10, -prec).toDouble();
  final minMove = format.minMove.isFinite && format.minMove > 0 ? format.minMove : precQuantum;
  final step = _chooseNiceStep((scale.max - scale.min) / maxTicks, minMove, precQuantum);
  final iEnd = (scale.max / step + 1e-9).floor();
  for (var i = (scale.min / step - 1e-9).ceil(); i <= iEnd && candidates.length < 200; i++) {
    push(cleanZero(toPrecision12(i * step)), 1);
  }
  return _filterCollisions(candidates, minGapPx);
}

// ---------- time ticks ----------

abstract final class TimeTickWeight {
  static const int second = 0, minute = 1, hour = 2, day = 3, month = 4, year = 5;
}

const List<String> _monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const int _daySec = 86400;
const double _tickClearancePx = 12;

String _pad2(int n) => n < 10 ? '0$n' : '$n';

bool _isDateKeyed(Timeframe tf) => tf.unit == TimeUnit.d || tf.unit == TimeUnit.w || tf.unit == TimeUnit.month;

String formatTimeLabel(num tSec, Timeframe tf, String timeZone, TimeZoneResolver resolver, int weight) {
  final dt = _isDateKeyed(tf) ? decomposeUtc(tSec) : decomposeInZone(tSec, timeZone, resolver);
  final monthName = _monthNames[dt.month - 1];
  if (weight >= TimeTickWeight.year) return '${dt.year}';
  if (weight >= TimeTickWeight.month) return monthName;
  if (weight >= TimeTickWeight.day) return '$monthName ${dt.day}';
  if (tf.unit == TimeUnit.month) return monthName;
  if (tf.unit == TimeUnit.d || tf.unit == TimeUnit.w) return '$monthName ${dt.day}';
  if (tf.unit == TimeUnit.s && (dt.second != 0 || weight < TimeTickWeight.minute)) {
    return '${_pad2(dt.hour)}:${_pad2(dt.minute)}:${_pad2(dt.second)}';
  }
  return '${_pad2(dt.hour)}:${_pad2(dt.minute)}';
}

typedef _Interval = ({String kind, int step, int nominalSec});

const List<_Interval> _niceIntervals = [
  (kind: 'sec', step: 1, nominalSec: 1), (kind: 'sec', step: 2, nominalSec: 2), (kind: 'sec', step: 5, nominalSec: 5),
  (kind: 'sec', step: 10, nominalSec: 10), (kind: 'sec', step: 15, nominalSec: 15), (kind: 'sec', step: 30, nominalSec: 30),
  (kind: 'min', step: 1, nominalSec: 60), (kind: 'min', step: 2, nominalSec: 120), (kind: 'min', step: 5, nominalSec: 300),
  (kind: 'min', step: 10, nominalSec: 600), (kind: 'min', step: 15, nominalSec: 900), (kind: 'min', step: 30, nominalSec: 1800),
  (kind: 'hour', step: 1, nominalSec: 3600), (kind: 'hour', step: 2, nominalSec: 7200), (kind: 'hour', step: 4, nominalSec: 14400),
  (kind: 'hour', step: 6, nominalSec: 21600), (kind: 'hour', step: 12, nominalSec: 43200), (kind: 'day', step: 1, nominalSec: _daySec),
  (kind: 'week', step: 1, nominalSec: 7 * _daySec), (kind: 'month', step: 1, nominalSec: 30 * _daySec),
  (kind: 'month', step: 3, nominalSec: 90 * _daySec), (kind: 'month', step: 6, nominalSec: 180 * _daySec),
  (kind: 'year', step: 1, nominalSec: 365 * _daySec), (kind: 'year', step: 2, nominalSec: 730 * _daySec),
  (kind: 'year', step: 5, nominalSec: 1825 * _daySec), (kind: 'year', step: 10, nominalSec: 3650 * _daySec),
];

List<int> _resolveLocalWallTime(int year, int month, int day, int hour, int minute, int second, String tz, TimeZoneResolver r) {
  final naive = daysFromCivil(year, month, day) * _daySec + hour * 3600 + minute * 60 + second;
  final off1 = r.offsetSeconds(tz, naive);
  final off2 = r.offsetSeconds(tz, naive - off1);
  final cand = naive - off2;
  bool same(CalendarDateTime dt) =>
      dt.year == year && dt.month == month && dt.day == day && dt.hour == hour && dt.minute == minute && dt.second == second;
  if (!same(decomposeInZone(cand, tz, r))) return const [];
  final out = [cand];
  final late = cand + 3600;
  if (r.offsetSeconds(tz, late) != off2 && same(decomposeInZone(late, tz, r))) out.add(late);
  return out;
}

int _boundaryWeight(int month, int day) =>
    month == 1 && day == 1 ? TimeTickWeight.year : (day == 1 ? TimeTickWeight.month : TimeTickWeight.day);

List<AxisTick> generateTimeTicks(TimeScale scale, Timeframe tf, String timeZone, TimeZoneResolver resolver, TextMeasurer text, FontSpec font) {
  if (scale.width <= 0 || scale.barSpacing <= 0) return const [];
  final vis = scale.visibleSlots();
  if (vis.to < vis.from) return const [];
  final cal = scale.calendar;
  final tStart = cal.timeOf(vis.from), tEnd = cal.timeOf(vis.to);
  if (tEnd < tStart) return const [];
  final tfNominal = nominalSeconds(tf);
  final avgWallSecPerSlot = math.max(1.0, (tEnd - tStart) / math.max(1, vis.to - vis.from));
  final wTime = text.measure(tf.unit == TimeUnit.s ? '00:00:00' : '00:00', font);
  final wDate = text.measure('Dec 28', font);
  final wYear = text.measure('2026', font);
  final isDateKeyed = _isDateKeyed(tf);
  final sampleW = isDateKeyed ? (tf.unit == TimeUnit.month ? wYear : wDate) : math.max(wTime, wDate);
  final targetSpacingPx = sampleW + _tickClearancePx + 8;

  var interval = _niceIntervals.last;
  for (final cand in _niceIntervals) {
    if (cand.nominalSec < tfNominal) continue;
    if (isDateKeyed && cand.nominalSec < _daySec) continue;
    final subDay = cand.kind == 'sec' || cand.kind == 'min' || cand.kind == 'hour';
    final secPerSlot = subDay ? tfNominal.toDouble() : avgWallSecPerSlot;
    if ((cand.nominalSec / secPerSlot) * scale.barSpacing >= targetSpacingPx) {
      interval = cand;
      break;
    }
  }

  final candidates = <num, ({double pos, String label, int weight})>{};
  void add(num key, double pos, num labelT, int weight) {
    if (pos < 0 || pos > scale.width || !pos.isFinite) return;
    final prev = candidates[key];
    if (prev != null && prev.weight >= weight) return;
    candidates[key] = (pos: cleanZero(pos), label: formatTimeLabel(labelT, tf, timeZone, resolver, weight), weight: weight);
  }

  ({double slot, num labelT})? mapTimeToSlot(int tSec, bool isDayBoundary) {
    if (isDateKeyed) {
      final slot = cal.slotAtOrAfter(tSec);
      return (slot: slot.toDouble(), labelT: cal.timeOf(slot));
    }
    if (cal.id == '24x7') {
      final aligned = alignTime(tSec, tf);
      return (slot: cal.slotOf(aligned) + (tSec - aligned) / tfNominal, labelT: tSec);
    }
    final slot = cal.slotAtOrAfter(tSec);
    final barOpen = cal.timeOf(slot);
    if (barOpen <= tSec && tSec < barOpen + tfNominal) return (slot: slot + (tSec - barOpen) / tfNominal, labelT: tSec);
    if (isDayBoundary) return (slot: slot.toDouble(), labelT: barOpen);
    return null;
  }

  final startDt = isDateKeyed ? decomposeUtc(tStart) : decomposeInZone(tStart, timeZone, resolver);
  final endDt = isDateKeyed ? decomposeUtc(tEnd) : decomposeInZone(tEnd, timeZone, resolver);
  final startDay = daysFromCivil(startDt.year, startDt.month, startDt.day) - 1;
  final endDay = daysFromCivil(endDt.year, endDt.month, endDt.day) + 1;

  void addInstants(List<int> instants, bool dayBoundary, int weight, {bool slotKey = true}) {
    for (final tSec in instants) {
      final mapped = mapTimeToSlot(tSec, dayBoundary);
      if (mapped == null) continue;
      add(slotKey ? mapped.slot : _jsRound(mapped.slot * 1e6), scale.slotToX(mapped.slot), mapped.labelT, weight);
    }
  }

  List<int> midnight(CalendarDateTime dt, int d) =>
      isDateKeyed ? [d * _daySec] : _resolveLocalWallTime(dt.year, dt.month, dt.day, 0, 0, 0, timeZone, resolver);

  switch (interval.kind) {
    case 'sec' || 'min' || 'hour':
      final stepSec = interval.nominalSec;
      final maxDays = math.min(endDay, startDay + 400);
      for (var d = startDay; d <= maxDays; d++) {
        final dt = decomposeUtc(d * _daySec);
        final dayWeight = _boundaryWeight(dt.month, dt.day);
        for (var off = 0; off < _daySec; off += stepSec) {
          final h = off ~/ 3600, m = (off % 3600) ~/ 60, s = off % 60;
          final isMidnight = off == 0;
          final weight = isMidnight
              ? dayWeight
              : (m == 0 && s == 0 ? TimeTickWeight.hour : (s == 0 ? TimeTickWeight.minute : TimeTickWeight.second));
          addInstants(_resolveLocalWallTime(dt.year, dt.month, dt.day, h, m, s, timeZone, resolver), isMidnight, weight, slotKey: false);
        }
      }
    case 'day':
      for (var d = startDay; d <= math.min(endDay, startDay + 4000); d++) {
        final dt = decomposeUtc(d * _daySec);
        addInstants(midnight(dt, d), true, _boundaryWeight(dt.month, dt.day));
      }
    case 'week':
      for (var d = startDay; d <= math.min(endDay, startDay + 20000); d++) {
        final dt = decomposeUtc(d * _daySec);
        if (dt.weekday != 1 && dt.day != 1) continue;
        addInstants(midnight(dt, d), true, dt.day == 1 ? _boundaryWeight(dt.month, dt.day) : TimeTickWeight.day);
      }
    case 'month':
      for (var mi = startDt.year * 12 + (startDt.month - 1) - 1; mi <= endDt.year * 12 + (endDt.month - 1) + 1; mi++) {
        final year = floorDiv(mi, 12), month = mi % 12 + 1;
        if (month != 1 && (month - 1) % interval.step != 0) continue;
        final instants = isDateKeyed
            ? [daysFromCivil(year, month, 1) * _daySec]
            : _resolveLocalWallTime(year, month, 1, 0, 0, 0, timeZone, resolver);
        addInstants(instants, true, month == 1 ? TimeTickWeight.year : TimeTickWeight.month);
      }
    default:
      for (var y = startDt.year - 1; y <= endDt.year + 1; y++) {
        if (y % interval.step != 0) continue;
        final instants =
            isDateKeyed ? [daysFromCivil(y, 1, 1) * _daySec] : _resolveLocalWallTime(y, 1, 1, 0, 0, 0, timeZone, resolver);
        addInstants(instants, true, TimeTickWeight.year);
      }
  }

  final sorted = candidates.values.toList()..sort((a, b) => b.weight != a.weight ? b.weight - a.weight : a.pos.compareTo(b.pos));
  final accepted = <({double pos, String label, int weight, double width})>[];
  for (final c in sorted) {
    final w = text.measure(c.label, font);
    if (accepted.any((a) => (c.pos - a.pos).abs() < math.max(w, a.width) + _tickClearancePx)) continue;
    accepted.add((pos: c.pos, label: c.label, weight: c.weight, width: w));
  }
  accepted.sort((a, b) => a.pos.compareTo(b.pos));
  return [for (final a in accepted) AxisTick(a.pos, a.label, a.weight)];
}
