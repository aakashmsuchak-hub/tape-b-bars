/// ChartController: the Dart counterpart of the TypeScript headless chart. Data in (history, ticks),
/// intents in (pan, zoom, hover), a display-list Scene out. A Flutter widget owns one and paints its
/// scenes; tests drive it with no Flutter at all.
library;

import 'dart:math' as math;

import 'analytics.dart';
import 'calendar.dart';
import 'display_list.dart';
import 'layout.dart';
import 'scales.dart';
import 'scene.dart';
import 'store.dart';
import 'theme.dart';
import 'timeframe.dart';
import 'types.dart';
import 'viewport.dart';

class ChartOptions {
  const ChartOptions({this.theme = darkTheme, this.barSpacing, this.coneHorizon, this.timeZone = 'UTC', this.simulated = false});
  final ChartTheme theme;
  final double? barSpacing;

  /// Expected-move cone look-ahead in slots; null = off.
  final int? coneHorizon;
  final String timeZone;
  final bool simulated;
}

class UtcResolver implements TimeZoneResolver {
  const UtcResolver();
  @override
  int offsetSeconds(String tz, int tSec) => tz == 'UTC' || tz == 'Etc/UTC' ? 0 : usEasternOffsetSeconds(tSec);
}

class ChartController {
  ChartController({required this.text, required this.clockMs, this.timeZones = const UtcResolver(), ChartOptions options = const ChartOptions()})
      : _options = options;

  final TextMeasurer text;
  final int Function() clockMs;
  final TimeZoneResolver timeZones;
  ChartOptions _options;
  SeriesDescriptor? _series;
  ReferenceSeriesStore? _store;
  SlotCalendar? _calendar;
  Timeframe? _tf;
  int _generation = 0;
  ViewportState _viewport = createInitialViewport(0);
  PriceRange? _range;
  double _width = 800, _height = 500;
  final AxisWidthHysteresis _axis = AxisWidthHysteresis();
  Crosshair? _crosshair;
  ({double x, double y})? _hover;

  /// Called whenever the next scene would differ (data, viewport, size or hover changed).
  void Function()? onInvalidate;

  ChartOptions get options => _options;
  ViewportState get viewport => _viewport;
  ReferenceSeriesStore? get store => _store;
  int get generation => _generation;

  void setOptions(ChartOptions options) {
    _options = options;
    _fitConeWhitespace();
    _invalidate();
  }

  /// Start a series; returns its generation key. Data for older generations is dropped.
  int setSeries(SeriesDescriptor series) {
    _series = series;
    _tf = parseTimeframe(series.timeframe);
    _calendar = createSlotCalendar(series.session, _tf!, resolver: timeZones);
    _store = ReferenceSeriesStore(timeframe: _tf!);
    _generation++;
    _viewport = createInitialViewport(_calendar!.slotAtOrAfter(clockMs() ~/ 1000).toDouble(), barSpacing: _options.barSpacing);
    _range = null;
    _fitConeWhitespace();
    _invalidate();
    return _generation;
  }

  /// Merge a history page. Bars whose bucket ended by asOf are final; the forming one is a snapshot.
  void mergeHistory(int generation, List<Bar> bars, int asOfMs) {
    final store = _store;
    if (store == null || generation != _generation) {
      store?.countStale(1);
      return;
    }
    final hadData = store.length > 0;
    store.mergeBars([
      for (final b in bars)
        bucketEnd(b.t, _tf!) * 1000 <= asOfMs
            ? BarUpdate(bar: b, authority: BarAuthority.finalBar, asOf: asOfMs)
            : BarUpdate(bar: b, authority: BarAuthority.snapshot, asOf: asOfMs),
    ]);
    if (!hadData && store.length > 0) {
      _viewport = createInitialViewport(_calendar!.slotOf(store.last()!.t).toDouble(),
          barSpacing: _viewport.barSpacing, rightOffsetSlots: _viewport.rightOffsetSlots);
    }
    _advance();
  }

  void pushTicks(int generation, List<Tick> ticks) {
    final store = _store;
    if (store == null || generation != _generation) {
      store?.countStale(ticks.length);
      return;
    }
    store.applyTicks(ticks);
    _advance();
  }

  void _advance() {
    final last = _store?.last();
    if (last != null) _viewport = advanceFollowLive(_viewport, _calendar!.slotOf(last.t).toDouble());
    _refreshCrosshair();
    _invalidate();
  }

  void resize(double width, double height) {
    if (width == _width && height == _height) return;
    _width = width;
    _height = height;
    _fitConeWhitespace();
    _invalidate();
  }

  ChartLayout layout() => computeLayout(_width, _height, _axis.currentWidth, false);

  void dispatch(Intent intent) {
    if (_store == null) return;
    switch (intent) {
      case Hover(:final x, :final y):
        _hover = (x: x, y: y);
        _refreshCrosshair();
      case HoverEnd():
        _hover = null;
        _crosshair = null;
      default:
        final plot = layout().plot;
        final first = _store!.first(), last = _store!.last();
        _viewport = reduceViewport(
            _viewport,
            intent,
            ViewportContext(
                width: plot.w,
                height: plot.h,
                firstDataSlot: first == null ? 0 : _calendar!.slotOf(first.t).toDouble(),
                lastDataSlot: last == null ? 0 : _calendar!.slotOf(last.t).toDouble(),
                minPrice: _range?.min ?? double.nan,
                maxPrice: _range?.max ?? double.nan,
                currentPriceRange: _range));
        if (intent is ZoomAt || intent is PanBy) _refreshCrosshair();
    }
    _invalidate();
  }

  void _refreshCrosshair() {
    final h = _hover;
    if (h == null || _store == null) return;
    final plot = layout().plot;
    final ts = TimeScale(_calendar!, _viewport.barSpacing, _viewport.rightSlot, plot.w);
    final slot = ts.xToSlot(h.x).round();
    final range = _range ?? const PriceRange(0, 1);
    final ps = PriceScale(range.min, range.max, plot.h, _viewport.priceMode);
    _crosshair = Crosshair(h.x, h.y.clamp(0, plot.h).toDouble(), slot, ps.yToPrice(h.y.clamp(0, plot.h).toDouble()), _calendar!.timeOf(slot));
  }

  void _fitConeWhitespace() {
    final horizon = _options.coneHorizon;
    var offset = defaultRightOffset;
    if (horizon != null) {
      final plotW = layout().plot.w;
      final share = plotW > 0 && plotW < 480 ? 0.35 : 0.45;
      final cap = plotW > 0 ? (plotW * share / _viewport.barSpacing).floorToDouble() : horizon + 3.0;
      offset = math.max(defaultRightOffset, math.min(horizon + 3.0, cap));
    }
    final delta = offset - _viewport.rightOffsetSlots;
    if (delta == 0) return;
    _viewport = _viewport.copyWith(rightOffsetSlots: offset, rightSlot: _viewport.followLive ? _viewport.rightSlot + delta : _viewport.rightSlot);
  }

  void _invalidate() => onInvalidate?.call();

  /// Build the scene for the current state. Pure with respect to the controller's inputs.
  Scene scene() {
    final store = _store, cal = _calendar, tf = _tf, series = _series;
    final theme = _options.theme;
    var lay = layout();
    if (store == null || cal == null || tf == null || series == null) {
      return Scene(width: _width, height: _height, base: [RectOp(0, 0, _width, _height, theme.background)], overlay: const []);
    }
    final ts = TimeScale(cal, _viewport.barSpacing, _viewport.rightSlot, lay.plot.w);
    final vis = ts.visibleSlots();
    var lo = double.infinity, hi = double.negativeInfinity;
    final startT = cal.timeOf(vis.from), endT = cal.timeOf(vis.to);
    for (var k = math.max(0, store.floorIndex(startT)); k < store.length; k++) {
      final b = store.at(k)!;
      if (b.t > endT) break;
      if (b.t < startT) continue;
      lo = math.min(lo, b.l);
      hi = math.max(hi, b.h);
    }
    final horizon = _options.coneHorizon;
    if (horizon != null && lo.isFinite) {
      final origin = liveConeOrigin(store, cal, tf);
      if (origin != null) {
        final outer = projectCone(store, cal, tf, origin, horizon, defaultVolatilityOptions, formingSlotOf(store, cal)).cone?.bands.last;
        if (outer != null) {
          for (var k = 0; k < outer.points.length; k += 3) {
            if (outer.points[k] < vis.from) continue;
            if (outer.points[k] > vis.to) break;
            hi = math.max(hi, outer.points[k + 1]);
            lo = math.min(lo, outer.points[k + 2]);
          }
        }
      }
    }
    _range = _viewport.priceRange ?? (lo.isFinite ? computeAutoscale(null, lo, hi, true) : (_range ?? const PriceRange(0, 1)));
    var ps = PriceScale(_range!.min, _range!.max, lay.plot.h, _viewport.priceMode);
    var priceTicks = generatePriceTicks(ps, series.priceFormat, text, theme.fonts.numeric);
    // Axis width from the widest label (+ padding), with hysteresis so ticks never jitter the layout.
    var widest = 0.0;
    for (final p in priceTicks) {
      widest = math.max(widest, text.measure(p.label, theme.fonts.numeric));
    }
    final last = store.last();
    if (last != null) widest = math.max(widest, text.measure(formatPrice(last.c, series.priceFormat), theme.fonts.numeric) + 10);
    _axis.update((widest + 18).ceilToDouble(), clockMs());
    final relaid = layout();
    if (relaid.plot.w != lay.plot.w) {
      lay = relaid;
      ps = PriceScale(_range!.min, _range!.max, lay.plot.h, _viewport.priceMode);
      priceTicks = generatePriceTicks(ps, series.priceFormat, text, theme.fonts.numeric);
    }
    final timeScale = TimeScale(cal, _viewport.barSpacing, _viewport.rightSlot, lay.plot.w);
    return buildScene(SceneInput(
      width: _width,
      height: _height,
      layout: lay,
      theme: theme,
      store: store,
      calendar: cal,
      timeframe: tf,
      priceFormat: series.priceFormat,
      timeScale: timeScale,
      priceScale: ps,
      timeTicks: generateTimeTicks(timeScale, tf, _options.timeZone, timeZones, text, theme.fonts.numeric),
      priceTicks: priceTicks,
      timeZone: _options.timeZone,
      timeZones: timeZones,
      text: text,
      coneHorizon: horizon,
      crosshair: _crosshair,
      simulated: _options.simulated,
    ));
  }
}
