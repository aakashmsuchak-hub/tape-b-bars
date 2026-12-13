/// Timeframe parsing and bucket arithmetic (packages/core/src/time/timeframe.ts).
library;

import 'util.dart';

enum TimeUnit { s, m, h, d, w, month }

class Timeframe {
  const Timeframe(this.n, this.unit);
  final int n;
  final TimeUnit unit;

  @override
  String toString() => '$n${unit == TimeUnit.month ? 'M' : unit.name}';

  @override
  bool operator ==(Object other) => other is Timeframe && other.n == n && other.unit == unit;

  @override
  int get hashCode => Object.hash(n, unit);
}

const Map<TimeUnit, int> unitSeconds = {
  TimeUnit.s: 1,
  TimeUnit.m: 60,
  TimeUnit.h: 3600,
  TimeUnit.d: 86400,
  TimeUnit.w: 604800,
};

final RegExp _tfRe = RegExp(r'^([1-9][0-9]{0,3})([smhdwM])$');

Timeframe parseTimeframe(String text) {
  final m = _tfRe.firstMatch(text);
  if (m == null) throw RangeError('Invalid timeframe "$text". Expected <n><s|m|h|d|w|M>, e.g. 5m.');
  final unit = switch (m.group(2)!) {
    's' => TimeUnit.s,
    'm' => TimeUnit.m,
    'h' => TimeUnit.h,
    'd' => TimeUnit.d,
    'w' => TimeUnit.w,
    _ => TimeUnit.month,
  };
  return Timeframe(int.parse(m.group(1)!), unit);
}

String formatTimeframe(Timeframe tf) => tf.toString();

int nominalSeconds(Timeframe tf) => tf.unit == TimeUnit.month ? tf.n * 30 * 86400 : tf.n * unitSeconds[tf.unit]!;

bool isFixedWidth(Timeframe tf) => tf.unit != TimeUnit.month && tf.unit != TimeUnit.w;

/// 1970-01-05 was a Monday.
const int _mondayEpoch = 4 * 86400;

int _monthIndexToEpoch(int monthIndex) {
  final year = floorDiv(monthIndex, 12);
  final month = monthIndex - year * 12; // 0..11
  return DateTime.utc(year, month + 1, 1).millisecondsSinceEpoch ~/ 1000;
}

int alignTime(num tSec, Timeframe tf, [int anchorSec = 0]) {
  final t = tSec.floor();
  switch (tf.unit) {
    case TimeUnit.w:
      final step = tf.n * unitSeconds[TimeUnit.w]!;
      return floorDiv(t - _mondayEpoch, step) * step + _mondayEpoch;
    case TimeUnit.month:
      final d = DateTime.fromMillisecondsSinceEpoch(t * 1000, isUtc: true);
      final monthIndex = d.year * 12 + (d.month - 1);
      final aligned = monthIndex - (((monthIndex % tf.n) + tf.n) % tf.n);
      return _monthIndexToEpoch(aligned);
    default:
      final step = tf.n * unitSeconds[tf.unit]!;
      return floorDiv(t - anchorSec, step) * step + anchorSec;
  }
}

int stepTime(int alignedSec, Timeframe tf, int delta, [int anchorSec = 0]) {
  if (tf.unit == TimeUnit.month) {
    final d = DateTime.fromMillisecondsSinceEpoch(alignedSec * 1000, isUtc: true);
    return _monthIndexToEpoch(d.year * 12 + (d.month - 1) + delta * tf.n);
  }
  final step = tf.n * unitSeconds[tf.unit]!;
  return alignTime(alignedSec, tf, anchorSec) + delta * step;
}

int bucketEnd(int alignedSec, Timeframe tf, [int anchorSec = 0]) => stepTime(alignedSec, tf, 1, anchorSec);

int bucketsBetween(int a, int b, Timeframe tf) {
  if (tf.unit == TimeUnit.month) {
    final da = DateTime.fromMillisecondsSinceEpoch(a * 1000, isUtc: true);
    final db = DateTime.fromMillisecondsSinceEpoch(b * 1000, isUtc: true);
    final months = (db.year - da.year) * 12 + (db.month - da.month);
    return months ~/ tf.n; // Math.trunc
  }
  return ((b - a) / (tf.n * unitSeconds[tf.unit]!)).round();
}
