/// Runs the TypeScript core's JSON conformance fixtures (fixtures/conformance/**) against the Dart port.
/// Same vectors, same expectations: if both languages pass, they behave identically on every case.
library;

import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:tape_b_bars_core/tape_b_bars_core.dart';
import 'package:test/test.dart';

final String fixtureRoot = '${Directory.current.path}/../../fixtures/conformance';

Object? _read(String rel) => jsonDecode(File('$fixtureRoot/$rel').readAsStringSync());
List<File> _files(String dir) => Directory('$fixtureRoot/$dir').listSync().whereType<File>().where((f) => f.path.endsWith('.json')).toList()
  ..sort((a, b) => a.path.compareTo(b.path));

double _d(Object? x) => (x! as num).toDouble();

Bar _bar(List<Object?> w) => Bar(t: (w[0]! as num).toInt(), o: _d(w[1]), h: _d(w[2]), l: _d(w[3]), c: _d(w[4]), v: w[5] == null ? double.nan : _d(w[5]));

Tick _tick(Map<String, Object?> j) => Tick(
    ts: (j['ts']! as num).toInt(),
    p: _d(j['p']),
    seq: (j['seq'] as num?)?.toInt(),
    size: (j['size'] as num?)?.toDouble(),
    id: j['id'] as String?);

const _flagNames = {'FINAL': BarFlag.finalBar, 'SNAPSHOT': BarFlag.snapshot, 'TICKS': BarFlag.ticks, 'REVISED': BarFlag.revised, 'CONFLICT': BarFlag.conflict};

List<Object?> _cellWire(BarCell c) => [
      c.t,
      c.o,
      c.h,
      c.l,
      c.c,
      c.v.isNaN ? null : c.v,
      [for (final e in _flagNames.entries) if (c.flags & e.value != 0) e.key],
    ];

bool _numEq(Object? a, Object? b) => a is num && b is num ? a.toDouble() == b.toDouble() : a == b;

void _expectWireBars(List<List<Object?>> actual, List<Object?> expected) {
  expect(actual.length, expected.length);
  for (var i = 0; i < actual.length; i++) {
    final e = expected[i]! as List<Object?>;
    for (var k = 0; k < 6; k++) {
      expect(_numEq(actual[i][k], e[k]), isTrue, reason: 'bar $i field $k: ${actual[i][k]} vs ${e[k]}');
    }
    expect(actual[i][6], e[6], reason: 'bar $i flags');
  }
}

ReferenceSeriesStore _runSeriesFixture(Map<String, Object?> fx) {
  final store = ReferenceSeriesStore(timeframe: parseTimeframe(fx['timeframe']! as String), retainBuckets: (fx['retainBuckets'] as num?)?.toInt() ?? 8);
  for (final step in (fx['steps']! as List).cast<Map<String, Object?>>()) {
    if (step['setHistory'] != null) store.setHistory([for (final w in step['setHistory']! as List) _bar((w as List).cast<Object?>())]);
    if (step['ticks'] != null) store.applyTicks([for (final t in step['ticks']! as List) _tick((t as Map).cast<String, Object?>())]);
    if (step['bars'] != null) {
      store.mergeBars([
        for (final u in (step['bars']! as List).cast<Map<String, Object?>>())
          BarUpdate(
              bar: _bar((u['bar']! as List).cast<Object?>()),
              authority: u['authority'] == 'snapshot' ? BarAuthority.snapshot : BarAuthority.finalBar,
              asOf: (u['asOf'] as num?)?.toInt(),
              cutoff: (u['cutoff'] as num?)?.toInt()),
      ]);
    }
  }
  return store;
}

void main() {
  group('series merge fixtures', () {
    for (final f in _files('series')) {
      final fx = (jsonDecode(f.readAsStringSync()) as Map).cast<String, Object?>();
      test('${fx['name']}: ${fx['description']}', () {
        final store = _runSeriesFixture(fx);
        final expectBlock = (fx['expect']! as Map).cast<String, Object?>();
        _expectWireBars([for (final c in store.slice(0, store.length)) _cellWire(c)], expectBlock['bars']! as List<Object?>);
        final stats = store.stats.toJson();
        for (final e in ((expectBlock['stats'] as Map?) ?? const {}).entries) {
          expect(stats[e.key], (e.value as num).toInt(), reason: 'stat ${e.key}');
        }
      });
    }
  });

  test('calendar fixtures (24x7)', () {
    for (final f in _files('calendars')) {
      final fx = (jsonDecode(f.readAsStringSync()) as Map).cast<String, Object?>();
      for (final c in (fx['cases']! as List).cast<Map<String, Object?>>()) {
        final cal = createSlotCalendar(c['session']! as String, parseTimeframe(c['timeframe']! as String));
        expect(cal.id, c['session']);
        for (final chk in (c['checks']! as List).cast<Map<String, Object?>>()) {
          final expected = chk['expect'];
          final actual = switch (chk['op']) {
            'slotOf' => cal.slotOf((chk['t']! as num).toInt()),
            'timeOf' => cal.timeOf(chk['slot']! as num),
            'slotAtOrAfter' => cal.slotAtOrAfter(chk['tSec']! as num),
            'isSessionBreak' => cal.isSessionBreak(chk['slot']! as num),
            _ => throw StateError('unknown op ${chk['op']}'),
          };
          expect(actual, expected, reason: '${c['timeframe']} ${chk['op']} $chk');
        }
      }
    }
  });

  test('scale fixtures (time scale, linear/log/percent price scale, formatPrice)', () {
    final fx = (_read('scales/linear-price.json')! as Map).cast<String, Object?>();
    final cal = createSlotCalendar('24x7', parseTimeframe('1m'));
    for (final t in (fx['timeScales']! as List).cast<Map<String, Object?>>()) {
      final ts = TimeScale(cal, _d(t['barSpacing']), _d(t['rightSlot']), _d(t['width']));
      for (final p in (t['slotToX']! as List).cast<Map<String, Object?>>()) {
        expect(ts.slotToX(_d(p['slot'])), closeTo(_d(p['expect']), 1e-9));
      }
      for (final p in (t['xToSlot']! as List).cast<Map<String, Object?>>()) {
        expect(ts.xToSlot(_d(p['x'])), closeTo(_d(p['expect']), 1e-9));
      }
      final vis = (t['visibleSlots']! as Map).cast<String, Object?>();
      expect(ts.visibleSlots(), (from: (vis['from']! as num).toInt(), to: (vis['to']! as num).toInt()));
    }
    for (final p in (fx['priceScales']! as List).cast<Map<String, Object?>>()) {
      final ps = PriceScale(_d(p['min']), _d(p['max']), _d(p['height']), PriceScaleMode.values.byName(p['mode']! as String), (p['base'] as num?)?.toDouble());
      for (final q in (p['priceToY']! as List).cast<Map<String, Object?>>()) {
        expect(ps.priceToY(_d(q['price'])), closeTo(_d(q['expect']), 1e-9));
      }
      for (final q in (p['yToPrice']! as List).cast<Map<String, Object?>>()) {
        expect(ps.yToPrice(_d(q['y'])), closeTo(_d(q['expect']), 1e-9));
      }
    }
    for (final f in (fx['formatPrice']! as List).cast<Map<String, Object?>>()) {
      final out = formatPrice(_d(f['price']), PriceFormat(precision: (f['precision']! as num).toInt(), minMove: _d(f['minMove'])),
          PriceScaleMode.values.byName(f['mode']! as String), (f['base'] as num?)?.toDouble());
      expect(out, f['expect']);
    }
  });

  test('viewport fixture (initial state, intents, anchored switch, autoscale)', () {
    final fx = (_read('viewport/anchored-zoom-and-switch.json')! as Map).cast<String, Object?>();
    final c = (fx['context']! as Map).cast<String, Object?>();
    final cpr = (c['currentPriceRange'] as Map?)?.cast<String, Object?>();
    final ctx = ViewportContext(
        width: _d(c['width']),
        height: _d(c['height']),
        firstDataSlot: _d(c['firstDataSlot']),
        lastDataSlot: _d(c['lastDataSlot']),
        minPrice: _d(c['minPrice']),
        maxPrice: _d(c['maxPrice']),
        currentPriceRange: cpr == null ? null : PriceRange(_d(cpr['min']), _d(cpr['max'])));
    final init = (fx['initial']! as Map).cast<String, Object?>();
    var state = createInitialViewport(_d(init['lastDataSlot']));
    final ie = (init['expect']! as Map).cast<String, Object?>();
    expect([state.rightSlot, state.barSpacing, state.followLive, state.rightOffsetSlots, state.priceMode.name, state.priceRange],
        [_d(ie['rightSlot']), _d(ie['barSpacing']), ie['followLive'], _d(ie['rightOffsetSlots']), ie['priceMode'], null]);
    for (final step in (fx['steps']! as List).cast<Map<String, Object?>>()) {
      state = reduceViewport(state, intentFromJson((step['intent']! as Map).cast<String, Object?>()), ctx);
      final e = (step['expect']! as Map).cast<String, Object?>();
      if (e.containsKey('barSpacing')) expect(state.barSpacing, closeTo(_d(e['barSpacing']), 1e-9), reason: step['name'] as String);
      if (e.containsKey('rightSlot')) expect(state.rightSlot, closeTo(_d(e['rightSlot']), 1e-9), reason: step['name'] as String);
      if (e.containsKey('followLive')) expect(state.followLive, e['followLive'], reason: step['name'] as String);
      if (e.containsKey('priceRange')) {
        final pr = (e['priceRange'] as Map?)?.cast<String, Object?>();
        if (pr == null) {
          expect(state.priceRange, isNull, reason: step['name'] as String);
        } else {
          expect(state.priceRange!.min, closeTo(_d(pr['min']), 1e-9), reason: step['name'] as String);
          expect(state.priceRange!.max, closeTo(_d(pr['max']), 1e-9), reason: step['name'] as String);
        }
      }
    }
    final sw = (fx['anchoredSwitch']! as Map).cast<String, Object?>();
    final fromCal = createSlotCalendar(sw['fromSession']! as String, parseTimeframe(sw['fromTimeframe']! as String));
    final toCal = createSlotCalendar(sw['toSession']! as String, parseTimeframe(sw['toTimeframe']! as String));
    final anchorT = (sw['anchorTimeSec']! as num).toInt();
    final swInit = createInitialViewport(fromCal.slotAtOrAfter(anchorT).toDouble(), barSpacing: _d(sw['barSpacing']));
    final switched = anchorSwitchViewport(swInit, fromCal, toCal, anchorT, _d(sw['anchorX']), _d(sw['width']));
    expect(switched.rightSlot, closeTo(_d(sw['expectRightSlot']), 1e-9));
    final toScale = TimeScale(toCal, switched.barSpacing, switched.rightSlot, _d(sw['width']));
    expect(toScale.xToSlot(_d(sw['anchorX'])), closeTo(_d(sw['expectDestSlot']), 1e-9));
    expect(toCal.timeOf(toScale.xToSlot(_d(sw['anchorX'])).round()), sw['expectDestTimeSec']);
    for (final a in (fx['autoscale']! as List).cast<Map<String, Object?>>()) {
      final prev = (a['prevRange'] as Map?)?.cast<String, Object?>();
      final out = computeAutoscale(prev == null ? null : PriceRange(_d(prev['min']), _d(prev['max'])), _d(a['dataMin']), _d(a['dataMax']),
          a['allowContract']! as bool, _d(a['paddingFrac']));
      final e = (a['expect']! as Map).cast<String, Object?>();
      expect(out.min, closeTo(_d(e['min']), 1e-9));
      expect(out.max, closeTo(_d(e['max']), 1e-9));
    }
  });

  group('analytics fixture (EWMA σ and σ ruler, 1e-12)', () {
    final fx = (_read('analytics/ewma-sigma-ruler.json')! as Map).cast<String, Object?>();
    final t0 = (fx['t0']! as num).toInt();
    final cal = _LocalCalendar(t0);
    final opts = VolatilityOptions(lambda: _d(fx['lambda']), minSamples: (fx['minSamples']! as num).toInt());
    ReferenceSeriesStore storeOf(List<Object?> bars) =>
        ReferenceSeriesStore(timeframe: parseTimeframe(fx['timeframe']! as String))..setHistory([for (final w in bars) _bar((w! as List).cast<Object?>())]);
    final base = (fx['bars']! as List).cast<Object?>();

    test('volatility checks', () {
      final store = storeOf(base);
      for (final vc in (fx['volatilityChecks']! as List).cast<Map<String, Object?>>()) {
        final e = (vc['expect']! as Map).cast<String, Object?>();
        final est = estimateVolatility(store, cal, (vc['asOfSlot']! as num).toInt(), opts, (vc['excludeFormingSlot'] as num?)?.toInt());
        expect(est.slot, e['slot']);
        expect(est.samples, e['samples']);
        if (e['sigma'] == null) {
          expect(est.sigma.isNaN, isTrue);
        } else {
          expect((est.sigma - _d(e['sigma'])).abs(), lessThan(1e-12));
        }
      }
    });

    for (final rc in (fx['rulerChecks']! as List).cast<Map<String, Object?>>()) {
      test('ruler: ${rc['name']}', () {
        final store = storeOf([...base, ...((rc['extraBars'] as List?) ?? const [])]);
        final m = measureMove(store, cal, rc['fromSlot']! as num, rc['toSlot']! as num, opts, (rc['excludeFormingSlot'] as num?)?.toInt());
        final e = (rc['expect']! as Map).cast<String, Object?>();
        const statusNames = {'ok': MeasureStatus.ok, 'insufficient-data': MeasureStatus.insufficientData, 'zero-volatility': MeasureStatus.zeroVolatility, 'same-slot': MeasureStatus.sameSlot};
        expect(m.status, statusNames[e['status']]);
        expect([m.fromSlot, m.toSlot, m.bars, m.gapSlots], [e['fromSlot'], e['toSlot'], e['bars'], e['gapSlots']]);
        for (final (actual, key) in [(m.fromPrice, 'fromPrice'), (m.toPrice, 'toPrice'), (m.change, 'change'), (m.changePct, 'changePct'), (m.logReturn, 'logReturn'), (m.sigmaPerBar, 'sigmaPerBar'), (m.zScore, 'zScore')]) {
          if (e[key] == null) {
            expect(actual.isNaN, isTrue, reason: key);
          } else {
            expect((actual - _d(e[key])).abs(), lessThan(1e-12), reason: key);
          }
        }
      });
    }
  });

  group('independent review regressions (packages/core/test/pr1-review.test.ts)', () {
    const t = 1797148800;
    ReferenceSeriesStore make() => ReferenceSeriesStore(timeframe: parseTimeframe('1m'), retainBuckets: 2);
    Tick tick(int minute, double p) => Tick(ts: (t + minute * 60 + 1) * 1000, p: p);
    Bar bar(int minute, double c) => Bar(t: t + minute * 60, o: c, h: c, l: c, c: c, v: double.nan);

    test('keeps REVISED after compaction and replay of the identical final', () {
      final s = make();
      final fin = BarUpdate(bar: bar(0, 101), authority: BarAuthority.finalBar);
      s.applyTicks([tick(0, 100)]);
      s.mergeBars([fin]);
      expect(s.first()!.flags & BarFlag.revised, BarFlag.revised);
      s.applyTicks([tick(1, 102), tick(2, 103)]);
      final before = s.first()!;
      s.mergeBars([fin]);
      expect(_cellWire(s.first()!), _cellWire(before));
    });
    test('applies the late-tick rule when history advanced the retention window', () {
      final s = make();
      s.applyTicks([tick(0, 100)]);
      s.mergeBars([for (final i in [1, 2]) BarUpdate(bar: bar(i, 102), authority: BarAuthority.finalBar)]);
      s.applyTicks([Tick(ts: (t + 5) * 1000, p: 900)]);
      expect(s.first()!.c, 100);
      expect(s.stats.ticksLateDropped, 1);
    });
    test('exact permutation guarantee for non-integer volume', () {
      final ticks = [for (final (i, size) in [0.1, 0.2, 0.3].indexed) Tick(ts: (t + 1) * 1000, p: 100, size: size, seq: i)];
      final a = make()..applyTicks(ticks);
      final b = make()..applyTicks(ticks.reversed.toList());
      expect(a.first()!.v, b.first()!.v);
    });
    test('invalidates the previous view when setHistory clears a nonempty series', () {
      final s = make();
      final prior = s.setHistory([bar(0, 100)]);
      final change = s.setHistory([]);
      expect(s.length, 0);
      expect(change.revision, greaterThan(prior.revision));
    });
  });

  test('order independence: 300 random permutations, duplications and batchings converge', () {
    final rnd = math.Random(20261213);
    for (var run = 0; run < 300; run++) {
      const t0 = 1797148800;
      final ticks = [for (var i = 0; i < rnd.nextInt(40); i++) Tick(ts: (t0 + rnd.nextInt(300)) * 1000, p: 90.0 + rnd.nextInt(21), seq: i + 1, size: rnd.nextBool() ? [0, 0.1, 0.2, 0.3, 1, 2.5, 7][rnd.nextInt(7)].toDouble() : null)];
      final bars = [
        for (var i = 0; i < rnd.nextInt(6); i++)
          () {
            final o = 90.0 + rnd.nextInt(21), c = 90.0 + rnd.nextInt(21);
            final b = Bar(t: t0 + rnd.nextInt(5) * 60, o: o, h: math.max(o, c) + rnd.nextInt(6), l: math.min(o, c) - rnd.nextInt(6), c: c, v: rnd.nextInt(101).toDouble());
            return rnd.nextBool()
                ? BarUpdate(bar: b, authority: BarAuthority.snapshot, asOf: (b.t + rnd.nextInt(60)) * 1000)
                : BarUpdate(bar: b, authority: BarAuthority.finalBar, asOf: [0, 1000, 2000][rnd.nextInt(3)]);
          }(),
      ];
      List<Object?> deliver(List<Object> events, int batch) {
        final s = ReferenceSeriesStore(timeframe: parseTimeframe('1m'), retainBuckets: 1000000);
        for (var i = 0; i < events.length; i += batch) {
          final chunk = events.sublist(i, math.min(events.length, i + batch));
          s.applyTicks(chunk.whereType<Tick>().toList());
          s.mergeBars(chunk.whereType<BarUpdate>().toList());
        }
        return [for (final c in s.slice(0, s.length)) _cellWire(c)];
      }

      final events = <Object>[...ticks, ...bars];
      final reference = deliver(events, 1);
      final shuffled = [...events, for (var d = 0; d < rnd.nextInt(10) && events.isNotEmpty; d++) events[rnd.nextInt(events.length)]]..shuffle(rnd);
      expect(deliver(shuffled, 1 + rnd.nextInt(7)), reference, reason: 'run $run');
    }
  });

  test('wire protocol parsing never throws and rejects malformed frames', () {
    expect(parseServerMessage('{"type":"tick","sym":"BTC/USD","ts":1797148801000,"p":48412.7,"seq":42}'), isA<ParseOk>());
    for (final bad in ['not json', '[]', 'null', '{"type":"tick","sym":"X","ts":"1","p":1,"seq":1}', '{"type":"hello","v":1,"epoch":"e","serverTime":1,"heartbeatMs":1}', '{"type":"nope"}', 'x' * 70000]) {
      expect(parseServerMessage(bad), isA<ParseError>(), reason: bad.length > 80 ? 'large frame' : bad);
    }
  });
}

/// The analytics fixture's local calendar: slot = floor((t - t0) / 60).
class _LocalCalendar implements SlotCalendar {
  _LocalCalendar(this.t0);
  final int t0;
  @override
  String get id => '24x7-local';
  @override
  int slotOf(int t) => floorDiv(t - t0, 60);
  @override
  int timeOf(num k) => t0 + k.toInt() * 60;
  @override
  int slotAtOrAfter(num tSec) => ((tSec - t0) / 60).ceil();
  @override
  bool isSessionBreak(num k) => false;
}
