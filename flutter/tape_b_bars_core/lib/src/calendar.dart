/// Session calendars (packages/core/src/time/calendar.ts, ADR 0002): bucket-open seconds <-> integer slots.
/// Pure integer arithmetic; `floorDiv` stands in for JavaScript's Math.floor division.
library;

import 'timeframe.dart';
import 'util.dart';

const int _daySec = 86400;
const int _weekSec = 7 * _daySec;
const int _satDayOffset = -5;
const int _satEpochSec = _satDayOffset * _daySec;
const int _fxOpenInWeek = 165600;
const int _fxCloseInWeek = 597600;
const int _fxActiveWeekSec = _fxCloseInWeek - _fxOpenInWeek;
const int _equityOpenSecOfDay = 9 * 3600 + 30 * 60;
const int _equityCloseSecOfDay = 16 * 3600;
const int _equitySessionSec = _equityCloseSecOfDay - _equityOpenSecOfDay;

/// Host-supplied time zone service (Flutter: package:timezone; tests: fixed offsets).
abstract interface class TimeZoneResolver {
  int offsetSeconds(String tz, int tSec);
}

abstract interface class SlotCalendar {
  String get id;
  int slotOf(int t);
  int timeOf(num k);
  int slotAtOrAfter(num tSec);
  bool isSessionBreak(num k);
}

class CalendarDateTime {
  const CalendarDateTime(this.year, this.month, this.day, this.hour, this.minute, this.second, this.weekday);
  final int year, month, day, hour, minute, second;

  /// 0 = Sunday .. 6 = Saturday.
  final int weekday;
}

int daysFromCivil(int year, int month, int day) {
  final y = year - (month <= 2 ? 1 : 0);
  final era = floorDiv(y >= 0 ? y : y - 399, 400);
  final yoe = y - era * 400;
  final mAdj = month + (month > 2 ? -3 : 9);
  final doy = floorDiv(153 * mAdj + 2, 5) + day - 1;
  final doe = yoe * 365 + floorDiv(yoe, 4) - floorDiv(yoe, 100) + doy;
  return era * 146097 + doe - 719468;
}

CalendarDateTime decomposeUtc(num tSec) {
  final t = tSec.floor();
  final dayIndex = floorDiv(t, _daySec);
  final daySeconds = t - dayIndex * _daySec;
  final z = dayIndex + 719468;
  final era = floorDiv(z >= 0 ? z : z - 146096, 146097);
  final doe = z - era * 146097;
  final yoe = floorDiv(doe - floorDiv(doe, 1460) + floorDiv(doe, 36524) - floorDiv(doe, 146096), 365);
  final y = yoe + era * 400;
  final doy = doe - (365 * yoe + floorDiv(yoe, 4) - floorDiv(yoe, 100));
  final mp = floorDiv(5 * doy + 2, 153);
  final day = doy - floorDiv(153 * mp + 2, 5) + 1;
  final month = mp + (mp < 10 ? 3 : -9);
  final year = y + (month <= 2 ? 1 : 0);
  return CalendarDateTime(year, month, day, daySeconds ~/ 3600, (daySeconds % 3600) ~/ 60, daySeconds % 60, (dayIndex + 4) % 7);
}

CalendarDateTime decomposeInZone(num tSec, String timeZone, TimeZoneResolver resolver) =>
    decomposeUtc((tSec + resolver.offsetSeconds(timeZone, tSec.floor())).floor());

/// US Eastern offset with 2007+ DST rules (deterministic fallback, as in the TypeScript core).
int usEasternOffsetSeconds(int tSec) {
  final year = decomposeUtc(tSec).year;
  final mar1 = daysFromCivil(year, 3, 1);
  final secondSunMar = 8 + ((7 - (mar1 + 4) % 7) % 7);
  final springForwardUtc = daysFromCivil(year, 3, secondSunMar) * _daySec + 7 * 3600;
  final nov1 = daysFromCivil(year, 11, 1);
  final firstSunNov = 1 + ((7 - (nov1 + 4) % 7) % 7);
  final fallBackUtc = daysFromCivil(year, 11, firstSunNov) * _daySec + 6 * 3600;
  return tSec >= springForwardUtc && tSec < fallBackUtc ? -14400 : -18000;
}

class UsEasternFallbackResolver implements TimeZoneResolver {
  const UsEasternFallbackResolver();
  @override
  int offsetSeconds(String tz, int tSec) => (tz == 'UTC' || tz == 'Etc/UTC') ? 0 : usEasternOffsetSeconds(tSec);
}

class Calendar24x7 implements SlotCalendar {
  Calendar24x7(this._tf) : _anchor = alignTime(0, _tf);
  final Timeframe _tf;
  final int _anchor;

  @override
  String get id => '24x7';
  @override
  int slotOf(int t) => bucketsBetween(_anchor, alignTime(t, _tf), _tf);
  @override
  int timeOf(num k) => stepTime(_anchor, _tf, k.truncate());
  @override
  int slotAtOrAfter(num tSec) => slotOf(alignTime(tSec, _tf));
  @override
  bool isSessionBreak(num k) => false;
}

int _weekdayOfDayIndex(int dayIndex) {
  final w = floorDiv(dayIndex - _satDayOffset, 7);
  final dow = dayIndex - (_satDayOffset + w * 7);
  return w * 5 + (dow - 2).clamp(0, 5);
}

int _dayIndexOfWeekday(int wd) {
  final w = floorDiv(wd, 5);
  final rem = wd - w * 5;
  return _satDayOffset + w * 7 + 2 + rem;
}

bool _isMonToFri(int dayIndex) => (dayIndex - _satDayOffset) % 7 >= 2;

int _gcd(int a, int b) {
  var x = a.abs(), y = b.abs();
  while (y != 0) {
    final t = x % y;
    x = y;
    y = t;
  }
  return x == 0 ? 1 : x;
}

class Calendar24x5 implements SlotCalendar {
  Calendar24x5(this._tf) {
    if (_tf.unit == TimeUnit.w || _tf.unit == TimeUnit.month) {
      _delegate = Calendar24x7(_tf);
      return;
    }
    if (_tf.unit == TimeUnit.d) {
      _step = _tf.n * _daySec;
      if (_tf.n == 1) return;
      _cycleSec = _tf.n * _weekSec;
      final opens = <int>[];
      for (var i = 0; i < 7; i++) {
        final b = i * _step;
        var hasWeekday = false;
        for (var d = 0; d < _tf.n; d++) {
          if (_isMonToFri(floorDiv(b + d * _daySec, _daySec))) {
            hasWeekday = true;
            break;
          }
        }
        if (hasWeekday) opens.add(b);
      }
      _setCycle(opens);
      return;
    }
    final step = _tf.n * unitSeconds[_tf.unit]!;
    _step = step;
    if (7200 % step == 0) {
      _closedFormDivisible = true;
      _slotsPerCycle = _fxActiveWeekSec ~/ step;
      _cycleSec = _weekSec;
      return;
    }
    final g = _gcd(step, _weekSec);
    final bucketsInCycle = _weekSec ~/ g;
    if (bucketsInCycle <= 4096) {
      final cycleSec = (step ~/ g) * _weekSec;
      final opens = <int>[];
      for (var i = 0; i < bucketsInCycle; i++) {
        final b = i * step;
        final w0 = floorDiv(b - _satEpochSec, _weekSec);
        var active = false;
        for (var w = w0; w <= w0 + 1; w++) {
          final wStart = _satEpochSec + w * _weekSec;
          if (b + step > wStart + _fxOpenInWeek && b < wStart + _fxCloseInWeek) {
            active = true;
            break;
          }
        }
        if (active) opens.add(b);
      }
      if (opens.isNotEmpty) {
        _cycleSec = cycleSec;
        _setCycle(opens);
        return;
      }
    }
    _delegate = Calendar24x7(_tf);
  }

  final Timeframe _tf;
  Calendar24x7? _delegate;
  int _step = 0;
  bool _closedFormDivisible = false;
  int _slotsPerCycle = 0;
  int _cycleSec = 0;
  List<int> _cycleOpens = const [];
  List<bool> _cycleBreaks = const [];

  void _setCycle(List<int> opens) {
    _cycleOpens = opens;
    _slotsPerCycle = opens.length;
    _cycleBreaks = [
      for (var idx = 0; idx < opens.length; idx++)
        (idx + 1 < opens.length ? opens[idx + 1] : opens[0] + _cycleSec) - (opens[idx] + _step) > 0,
    ];
  }

  @override
  String get id => '24x5';

  @override
  int slotOf(int t) => _delegate?.slotOf(t) ?? slotAtOrAfter(alignTime(t, _tf));

  @override
  int timeOf(num k) {
    if (_delegate != null) return _delegate!.timeOf(k);
    final slot = k.truncate();
    if (_tf.unit == TimeUnit.d && _tf.n == 1) return _dayIndexOfWeekday(slot) * _daySec;
    if (_closedFormDivisible) {
      final w = floorDiv(slot, _slotsPerCycle);
      final rem = slot - w * _slotsPerCycle;
      return _satEpochSec + w * _weekSec + _fxOpenInWeek + rem * _step;
    }
    final c = floorDiv(slot, _slotsPerCycle);
    final rem = slot - c * _slotsPerCycle;
    return c * _cycleSec + _cycleOpens[rem];
  }

  @override
  int slotAtOrAfter(num tSecNum) {
    if (_delegate != null) return _delegate!.slotAtOrAfter(tSecNum);
    final tSec = tSecNum.floor();
    if (_tf.unit == TimeUnit.d && _tf.n == 1) {
      final dayIdx = floorDiv(tSec, _daySec);
      final w = floorDiv(dayIdx - _satDayOffset, 7);
      final dow = dayIdx - (_satDayOffset + w * 7);
      return dow >= 2 ? _weekdayOfDayIndex(dayIdx) : w * 5;
    }
    if (_closedFormDivisible) {
      final w = floorDiv(tSec - _satEpochSec, _weekSec);
      final off = tSec - (_satEpochSec + w * _weekSec);
      if (off < _fxOpenInWeek) return w * _slotsPerCycle;
      if (off < _fxCloseInWeek) return w * _slotsPerCycle + floorDiv(off - _fxOpenInWeek, _step);
      return (w + 1) * _slotsPerCycle;
    }
    final aligned = alignTime(tSec, _tf);
    final c = floorDiv(aligned, _cycleSec);
    final off = aligned - c * _cycleSec;
    var lo = 0, hi = _cycleOpens.length - 1, ans = -1;
    while (lo <= hi) {
      final mid = (lo + hi) >> 1;
      if (_cycleOpens[mid] >= off) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans != -1 ? c * _slotsPerCycle + ans : (c + 1) * _slotsPerCycle;
  }

  @override
  bool isSessionBreak(num k) {
    if (_delegate != null) return false;
    final slot = k.truncate();
    if (_tf.unit == TimeUnit.d && _tf.n == 1) return slot % 5 == 4;
    final rem = slot % _slotsPerCycle;
    if (_closedFormDivisible) return rem == _slotsPerCycle - 1;
    return _cycleBreaks[rem];
  }
}

final RegExp _dateRe = RegExp(r'^(\d{4})-(\d{2})-(\d{2})$');

class CalendarUsEquity implements SlotCalendar {
  CalendarUsEquity(this._tf, {TimeZoneResolver? resolver, String timeZone = 'America/New_York', List<String> holidays = const []})
      : _resolver = resolver ?? const UsEasternFallbackResolver(),
        _tz = timeZone {
    for (final h in holidays) {
      final m = _dateRe.firstMatch(h);
      if (m == null) continue;
      final dayIdx = daysFromCivil(int.parse(m.group(1)!), int.parse(m.group(2)!), int.parse(m.group(3)!));
      if (_isMonToFri(dayIdx)) _holidayDays.add(dayIdx);
    }
    _holidayWeekdays = _holidayDays.map(_weekdayOfDayIndex).toList()..sort();
    if (_tf.unit == TimeUnit.w || _tf.unit == TimeUnit.month || (_tf.unit == TimeUnit.d && _tf.n > 1)) {
      _delegate = Calendar24x7(_tf);
      return;
    }
    if (_tf.unit == TimeUnit.d) {
      _step = _daySec;
      _slotsPerDay = 1;
      return;
    }
    _step = _tf.n * unitSeconds[_tf.unit]!;
    _slotsPerDay = (_equitySessionSec / _step).ceil().clamp(1, 1 << 30);
  }

  final Timeframe _tf;
  final TimeZoneResolver _resolver;
  final String _tz;
  final Set<int> _holidayDays = {};
  List<int> _holidayWeekdays = const [];
  Calendar24x7? _delegate;
  int _step = 0;
  int _slotsPerDay = 1;

  @override
  String get id => 'us-equity';

  bool _isTradingDay(int dayIndex) => _isMonToFri(dayIndex) && !_holidayDays.contains(dayIndex);

  int _tradingDayOf(int dayIndex) {
    final wd = _weekdayOfDayIndex(dayIndex);
    var lo = 0, hi = _holidayWeekdays.length;
    while (lo < hi) {
      final mid = (lo + hi) >> 1;
      if (_holidayWeekdays[mid] < wd) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return wd - lo;
  }

  int _dayIndexOfTradingDay(int td) {
    var lo = 0, hi = _holidayWeekdays.length;
    while (lo < hi) {
      final mid = (lo + hi) >> 1;
      if (_holidayWeekdays[mid] - mid <= td) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return _dayIndexOfWeekday(td + lo);
  }

  int _nextTradingDay(int start) {
    var d = start;
    int dowOf(int x) => (x - _satDayOffset) % 7;
    if (dowOf(d) == 0) {
      d += 2;
    } else if (dowOf(d) == 1) {
      d += 1;
    }
    while (_holidayDays.contains(d)) {
      d += 1;
      if (dowOf(d) == 0) {
        d += 2;
      } else if (dowOf(d) == 1) {
        d += 1;
      }
    }
    return d;
  }

  int _localWallUtc(int dayIndex, int secOfDay) {
    final baseUtc = dayIndex * _daySec + secOfDay;
    final off1 = _resolver.offsetSeconds(_tz, baseUtc + 18000);
    final cand = baseUtc - off1;
    final off2 = _resolver.offsetSeconds(_tz, cand);
    return off2 == off1 ? cand : baseUtc - off2;
  }

  @override
  int slotOf(int t) {
    if (_delegate != null) return _delegate!.slotOf(t);
    if (_tf.unit == TimeUnit.d) {
      final dayIdx = floorDiv(alignTime(t, _tf), _daySec);
      return _tradingDayOf(_isTradingDay(dayIdx) ? dayIdx : _nextTradingDay(dayIdx));
    }
    return slotAtOrAfter(t);
  }

  @override
  int timeOf(num k) {
    if (_delegate != null) return _delegate!.timeOf(k);
    final slot = k.truncate();
    if (_tf.unit == TimeUnit.d) return _dayIndexOfTradingDay(slot) * _daySec;
    final td = floorDiv(slot, _slotsPerDay);
    final inDay = slot - td * _slotsPerDay;
    return _localWallUtc(_dayIndexOfTradingDay(td), _equityOpenSecOfDay) + inDay * _step;
  }

  @override
  int slotAtOrAfter(num tSecNum) {
    if (_delegate != null) return _delegate!.slotAtOrAfter(tSecNum);
    final tSec = tSecNum.floor();
    if (_tf.unit == TimeUnit.d) {
      final dayIdx = floorDiv(tSec, _daySec);
      return _tradingDayOf(_isTradingDay(dayIdx) ? dayIdx : _nextTradingDay(dayIdx));
    }
    final dayIdx = floorDiv(tSec + _resolver.offsetSeconds(_tz, tSec), _daySec);
    if (_isTradingDay(dayIdx)) {
      final open = _localWallUtc(dayIdx, _equityOpenSecOfDay);
      final close = _localWallUtc(dayIdx, _equityCloseSecOfDay);
      final td = _tradingDayOf(dayIdx);
      if (tSec < open) return td * _slotsPerDay;
      if (tSec < close) {
        final inDay = floorDiv(tSec - open, _step);
        return td * _slotsPerDay + (inDay < _slotsPerDay - 1 ? inDay : _slotsPerDay - 1);
      }
      return (td + 1) * _slotsPerDay;
    }
    return _tradingDayOf(_nextTradingDay(dayIdx)) * _slotsPerDay;
  }

  @override
  bool isSessionBreak(num k) {
    if (_delegate != null) return false;
    final slot = k.truncate();
    if (_tf.unit == TimeUnit.d) return _dayIndexOfTradingDay(slot + 1) - _dayIndexOfTradingDay(slot) > 1;
    return slot % _slotsPerDay == _slotsPerDay - 1;
  }
}

SlotCalendar createSlotCalendar(String session, Timeframe tf, {TimeZoneResolver? resolver, List<String> holidays = const []}) =>
    switch (session) {
      '24x5' => Calendar24x5(tf),
      'us-equity' => CalendarUsEquity(tf, resolver: resolver, holidays: holidays),
      _ => Calendar24x7(tf),
    };
