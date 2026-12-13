/// Reference series store (packages/core/src/series/store.ts): the executable oracle, and the store the
/// first release ships on. Same rules, same counters, same digest.
library;

import 'resolve.dart';
import 'timeframe.dart';
import 'types.dart';

/// Lowest integer that is exact on every Dart target, including the web (JavaScript numbers).
const int _minSafeInt = -9007199254740991;

class ChangeSet {
  const ChangeSet({required this.revision, this.touchedFrom, this.touchedTo, required this.appended, required this.reset, this.needsRepair = const []});
  final int revision;
  final int? touchedFrom;
  final int? touchedTo;
  final bool appended;
  final bool reset;
  final List<int> needsRepair;
  bool get touched => touchedFrom != null;
}

class RevisionDetail {
  const RevisionDetail(this.t, this.provisional, this.finalBar);
  final int t;
  final Bar provisional;
  final Bar finalBar;
}

class SeriesDigest {
  const SeriesDigest({required this.from, required this.to, required this.count, required this.revised, required this.conflicts, required this.hash});
  final int from, to, count, revised, conflicts;
  final String hash;
}

class _Inputs {
  _Inputs(this.t);
  final int t;
  final List<FinalInput> finals = [];
  List<SnapshotInput> snapshots = [];
  final Map<String, Tick> ticks = {};
  SnapshotInput? folded;
  int foldedFlags = 0;
  bool compacted = false;
}

class ReferenceSeriesStore {
  ReferenceSeriesStore({required Timeframe timeframe, int anchorSec = 0, int retainBuckets = 8, int maxTicksPerBucket = 2048})
      : _tf = timeframe,
        _anchor = anchorSec,
        _retain = retainBuckets < 1 ? 1 : retainBuckets,
        _maxTicks = maxTicksPerBucket < 16 ? 16 : maxTicksPerBucket;

  final Timeframe _tf;
  final int _anchor;
  final int _retain;
  final int _maxTicks;
  final Map<int, _Inputs> _buckets = {};
  List<int> _times = [];
  final Map<int, BarCell> _cells = {};
  int _revision = 0;
  final IngestStats _stats = IngestStats();

  int get revision => _revision;
  int get length => _times.length;
  IngestStats get stats => _stats.copy();

  ChangeSet setHistory(List<Bar> bars, [int rev = 0]) {
    final hadContent = _times.isNotEmpty;
    _buckets.clear();
    _cells.clear();
    _times = [];
    final cs = mergeBars([for (final b in bars) BarUpdate(bar: b, authority: BarAuthority.finalBar, asOf: rev)]);
    if (cs.touched) {
      return ChangeSet(revision: cs.revision, touchedFrom: cs.touchedFrom, touchedTo: cs.touchedTo, appended: cs.appended, reset: true);
    }
    if (hadContent) _revision++;
    return ChangeSet(revision: _revision, appended: false, reset: true);
  }

  ChangeSet mergeBars(List<BarUpdate> updates) {
    final touched = <int>[];
    final prevLast = _lastTime();
    for (final u in updates) {
      final aligned = alignTime(u.bar.t, _tf, _anchor);
      if (!isValidBar(u.bar) || aligned != u.bar.t || (u.authority == BarAuthority.snapshot && u.asOf == null)) {
        _stats.barsInvalid++;
        continue;
      }
      final b = _bucket(u.bar.t);
      if (u.authority == BarAuthority.finalBar) {
        b.finals.add(FinalInput(u.bar, u.asOf ?? 0));
      } else {
        final asOf = u.asOf!;
        b.snapshots.add(SnapshotInput(u.bar, asOf, u.cutoff ?? asOf - snapshotCutoffSlackMs));
      }
      _stats.barsApplied++;
      touched.add(u.bar.t);
    }
    final cs = _commit(touched, prevLast, const []);
    _compact();
    return cs;
  }

  ChangeSet applyTicks(List<Tick> ticks) {
    final touched = <int>[];
    final repair = <int>[];
    final prevLast = _lastTime();
    for (final tick in ticks) {
      if (!isValidTick(tick)) {
        _stats.ticksInvalid++;
        continue;
      }
      final t = alignTime((tick.ts / 1000).floor(), _tf, _anchor);
      if (t < _horizonTime() || (_buckets[t]?.compacted ?? false)) {
        _stats.ticksLateDropped++;
        if (!repair.contains(t)) repair.add(t);
        continue;
      }
      final b = _bucket(t);
      final key = tickIdentity(tick);
      if (b.ticks.containsKey(key)) {
        _stats.ticksDuplicate++;
        continue;
      }
      b.ticks[key] = tick;
      if (b.finals.isNotEmpty) {
        _stats.ticksIgnoredFinal++;
      } else {
        _stats.ticksApplied++;
      }
      if (b.ticks.length > _maxTicks) _fold(b);
      touched.add(t);
    }
    final cs = _commit(touched, prevLast, repair);
    _compact();
    return cs;
  }

  void countStale(int n) => _stats.staleDropped += n;

  int indexOf(int t) {
    final i = floorIndex(t);
    return i >= 0 && _times[i] == t ? i : -1;
  }

  int floorIndex(num t) {
    var lo = 0, hi = _times.length - 1, ans = -1;
    while (lo <= hi) {
      final mid = (lo + hi) >> 1;
      if (_times[mid] <= t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  BarCell? at(int index) => (index < 0 || index >= _times.length) ? null : _cells[_times[index]];
  BarCell? first() => at(0);
  BarCell? last() => at(_times.length - 1);
  List<BarCell> slice(int fromIndex, int toIndex) {
    final end = toIndex < _times.length ? toIndex : _times.length;
    return [for (var i = fromIndex < 0 ? 0 : fromIndex; i < end; i++) at(i)!];
  }

  RevisionDetail? revisionDetail(int t) {
    final cell = _cells[t];
    final b = _buckets[t];
    if (cell == null || b == null || (cell.flags & BarFlag.revised) == 0) return null;
    final provisional = resolveProvisional(_provisionalInputs(b));
    if (provisional == null) return null;
    return RevisionDetail(t, provisional, Bar(t: t, o: cell.o, h: cell.h, l: cell.l, c: cell.c, v: cell.v));
  }

  SeriesDigest digest(int fromT, int toT) {
    var h = 0x811c9dc5;
    var count = 0, revised = 0, conflicts = 0;
    void mix(String s) {
      for (final cu in s.codeUnits) {
        h = ((h ^ cu) * 0x01000193) & 0xffffffff;
      }
      h = ((h ^ 0x7c) * 0x01000193) & 0xffffffff;
    }

    final start = floorIndex(fromT - 1) + 1;
    for (var i = start < 0 ? 0 : start; i < _times.length; i++) {
      final c = at(i)!;
      if (c.t > toT) break;
      count++;
      if (c.flags & BarFlag.revised != 0) revised++;
      if (c.flags & BarFlag.conflict != 0) conflicts++;
      for (final x in [c.t.toDouble(), c.o, c.h, c.l, c.c, c.v.isNaN ? double.nan : double.parse(c.v.toStringAsPrecision(10)), c.flags.toDouble()]) {
        mix(_jsNumberString(x));
      }
    }
    return SeriesDigest(from: fromT, to: toT, count: count, revised: revised, conflicts: conflicts, hash: h.toRadixString(16).padLeft(8, '0'));
  }

  int _lastTime() => _times.isEmpty ? _minSafeInt : _times.last;

  int _horizonTime() {
    final n = _times.length;
    return n > _retain ? _times[n - _retain] : _minSafeInt;
  }

  _Inputs _bucket(int t) => _buckets.putIfAbsent(t, () => _Inputs(t));

  ChangeSet _commit(List<int> touched, int prevLast, List<int> needsRepair) {
    if (touched.isEmpty) return ChangeSet(revision: _revision, appended: false, reset: false, needsRepair: needsRepair);
    int? from, to;
    for (final t in touched) {
      final cell = _resolveInputs(_buckets[t]!);
      if (cell == null) continue;
      if (!_cells.containsKey(t)) _times.insert(floorIndex(t) + 1, t);
      _cells[t] = cell;
      if (from == null || t < from) from = t;
      if (to == null || t > to) to = t;
    }
    _revision++;
    return ChangeSet(revision: _revision, touchedFrom: from, touchedTo: to, appended: to != null && to > prevLast, reset: false, needsRepair: needsRepair);
  }

  void _fold(_Inputs b) {
    final prov = resolveProvisional(_provisionalInputs(b));
    var newest = _minSafeInt;
    for (final tk in b.ticks.values) {
      if (tk.ts > newest) newest = tk.ts;
    }
    if (prov != null) b.folded = SnapshotInput(prov, newest, newest);
    b.foldedFlags |= (b.ticks.isNotEmpty ? BarFlag.ticks : 0) | (b.snapshots.isNotEmpty ? BarFlag.snapshot : 0);
    b.ticks.clear();
    b.snapshots = [];
  }

  void _compact() {
    final horizon = _horizonTime();
    for (final t in _times) {
      if (t >= horizon) break;
      final b = _buckets[t];
      if (b == null || b.compacted) continue;
      if (b.ticks.isNotEmpty || b.snapshots.isNotEmpty) _fold(b);
      b.compacted = true;
    }
  }
}

BucketInputs _provisionalInputs(_Inputs b) => BucketInputs(
      t: b.t,
      finals: const [],
      snapshots: b.folded != null ? [b.folded!, ...b.snapshots] : b.snapshots,
      ticks: b.ticks.values.toList(),
    );

BarCell? _resolveInputs(_Inputs b) {
  final inputs = _provisionalInputs(b);
  final cell = resolveBucket(BucketInputs(t: inputs.t, finals: b.finals, snapshots: inputs.snapshots, ticks: inputs.ticks));
  if (cell == null) return null;
  if (b.folded == null) return cell;
  final ownSnapshot = b.snapshots.isNotEmpty || (b.foldedFlags & BarFlag.snapshot) != 0 ? BarFlag.snapshot : 0;
  return cell.withFlags((cell.flags & ~BarFlag.snapshot) | ownSnapshot | (b.foldedFlags & BarFlag.ticks));
}

/// JavaScript `String(number)` for the values the digest hashes (integers print without ".0"), so a Dart
/// digest equals the TypeScript digest for the same bars.
String _jsNumberString(double x) {
  if (x.isNaN) return 'n';
  if (x == x.truncateToDouble() && x.abs() < 1e21) return x.toInt().toString();
  return x.toString();
}
