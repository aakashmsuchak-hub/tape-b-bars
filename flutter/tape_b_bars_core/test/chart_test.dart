import 'dart:math' as math;

import 'package:tape_b_bars_core/tape_b_bars_core.dart';
import 'package:test/test.dart';

class _Measure implements TextMeasurer {
  @override
  double measure(String text, FontSpec font) => text.length * font.size * 0.6;
}

const _btc = SeriesDescriptor(symbol: 'BTC/USD', timeframe: '1m', priceFormat: PriceFormat(precision: 2, minMove: 0.01, usd: true), session: '24x7', hasVolume: false);
const _t0 = 1797148800;

List<Bar> _walk(int n) {
  final r = math.Random(7);
  var p = 96000.0;
  return [
    for (var i = 0; i < n; i++)
      () {
        final o = p;
        p *= math.exp(0.002 * (r.nextDouble() - 0.5) * 3.4);
        return Bar(t: _t0 + i * 60, o: o, h: math.max(o, p) * 1.0004, l: math.min(o, p) * 0.9996, c: p, v: double.nan);
      }(),
  ];
}

void main() {
  final now = (_t0 + 120 * 60) * 1000 + 10000;
  ChartController make([ChartOptions o = const ChartOptions()]) => ChartController(text: _Measure(), clockMs: () => now, options: o)..resize(960, 540);

  test('history becomes candles, axes and a last-price pill', () {
    final c = make();
    c.mergeHistory(c.setSeries(_btc), _walk(120), now);
    final s = c.scene();
    final candles = s.base.whereType<CandlesOp>().single;
    expect(candles.x.length, greaterThan(50));
    expect(s.base.whereType<TextOp>().where((t) => t.text.startsWith('\$')).length, greaterThan(3));
    expect(s.overlay.whereType<TextOp>().any((t) => t.background != null), isTrue);
  });

  test('stale generations are rejected and counted', () {
    final c = make();
    final g1 = c.setSeries(_btc);
    final g2 = c.setSeries(_btc);
    c.mergeHistory(g1, _walk(50), now);
    expect(c.store!.length, 0);
    expect(c.store!.stats.staleDropped, 1);
    c.mergeHistory(g2, _walk(50), now);
    expect(c.store!.length, 50);
  });

  test('cone option draws fading 1σ/2σ bands with the same σ as the ruler', () {
    final c = make(const ChartOptions(coneHorizon: 20));
    c.mergeHistory(c.setSeries(_btc), _walk(120), now);
    final areas = c.scene().base.whereType<AreaOp>().toList();
    expect(areas, hasLength(2));
    expect(areas.every((a) => a.fadeTo != null), isTrue);
    expect(c.scene().base.whereType<TextOp>().any((t) => t.text.contains('no drift assumed')), isTrue);
  });

  test('zoom intents keep the slot under the pointer fixed', () {
    final c = make();
    c.mergeHistory(c.setSeries(_btc), _walk(120), now);
    final plot = c.layout().plot;
    final before = TimeScale(createSlotCalendar('24x7', parseTimeframe('1m')), c.viewport.barSpacing, c.viewport.rightSlot, plot.w).xToSlot(300);
    c.dispatch(const ZoomAt(300, 1.7));
    final after = TimeScale(createSlotCalendar('24x7', parseTimeframe('1m')), c.viewport.barSpacing, c.viewport.rightSlot, plot.w).xToSlot(300);
    expect(after, closeTo(before, 1e-9));
  });

  test('scenes round-trip through JSON (the cross-language contract)', () {
    final c = make(const ChartOptions(coneHorizon: 20));
    c.mergeHistory(c.setSeries(_btc), _walk(120), now);
    c.dispatch(const Hover(400, 200));
    final s = c.scene();
    final back = Scene.fromJson(s.toJson());
    expect(back.toJson(), s.toJson());
  });
}
