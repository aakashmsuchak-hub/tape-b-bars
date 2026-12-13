import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:flutter/widgets.dart' hide TextAlign, TextBaseline;
import 'package:flutter_test/flutter_test.dart';
import 'package:tape_b_bars_flutter/tape_b_bars_flutter.dart' as tb;

const _t0 = 1797148800;

List<tb.Bar> _walk(int n) {
  final r = math.Random(3);
  var p = 96000.0;
  return [
    for (var i = 0; i < n; i++)
      () {
        final o = p;
        p *= math.exp(0.002 * (r.nextDouble() - 0.5) * 3.4);
        return tb.Bar(t: _t0 + i * 60, o: o, h: math.max(o, p) * 1.0004, l: math.min(o, p) * 0.9996, c: p, v: double.nan);
      }(),
  ];
}

void main() {
  testWidgets('drag pans through the core reducer; disposal leaves nothing running', (tester) async {
    final now = (_t0 + 200 * 60) * 1000;
    final chart = tb.ChartController(text: tb.FlutterTextMeasurer(), clockMs: () => now, options: const tb.ChartOptions(coneHorizon: 20));
    final gen = chart.setSeries(const tb.SeriesDescriptor(
        symbol: 'BTC/USD', timeframe: '1m', priceFormat: tb.PriceFormat(precision: 2, minMove: 0.01, usd: true), session: '24x7', hasVolume: false));
    chart.mergeHistory(gen, _walk(200), now);

    await tester.pumpWidget(Directionality(
      textDirection: TextDirection.ltr,
      child: SizedBox(width: 800, height: 450, child: tb.TapeBBarsChart(controller: chart)),
    ));
    expect(find.byType(CustomPaint), findsWidgets);
    final before = chart.viewport.rightSlot;
    await tester.drag(find.byType(tb.TapeBBarsChart), const Offset(240, 0));
    await tester.pump(const Duration(milliseconds: 50));
    expect(chart.viewport.rightSlot, lessThan(before)); // dragged right = earlier time
    expect(chart.viewport.followLive, isFalse);

    await tester.pumpAndSettle(); // let any fling decay
    await tester.pumpWidget(const SizedBox());
    expect(chart.onInvalidate, isNull); // the widget detached itself
  });

  testWidgets('pointer scroll zooms at the pointer', (tester) async {
    final now = (_t0 + 200 * 60) * 1000;
    final chart = tb.ChartController(text: tb.FlutterTextMeasurer(), clockMs: () => now);
    chart.mergeHistory(chart.setSeries(const tb.SeriesDescriptor(
        symbol: 'BTC/USD', timeframe: '1m', priceFormat: tb.PriceFormat(precision: 2, minMove: 0.01), session: '24x7', hasVolume: false)), _walk(200), now);
    await tester.pumpWidget(Directionality(
        textDirection: TextDirection.ltr, child: SizedBox(width: 800, height: 450, child: tb.TapeBBarsChart(controller: chart))));
    final spacing = chart.viewport.barSpacing;
    final center = tester.getCenter(find.byType(tb.TapeBBarsChart));
    final pointer = TestPointer(1, PointerDeviceKind.mouse);
    await tester.sendEventToBinding(pointer.hover(center));
    await tester.sendEventToBinding(pointer.scroll(const Offset(0, -120)));
    await tester.pump();
    expect(chart.viewport.barSpacing, greaterThan(spacing));
  });
}
