import 'package:flutter/material.dart' hide TextAlign, TextBaseline;
import 'package:tape_b_bars_flutter/tape_b_bars_flutter.dart' as tb;

/// Tape B Bars on Flutter: the same engine contract as the web demo, painted by a CustomPainter.
///
/// Relay and cone, in order of precedence:
///   web:    ?relay=https://host&cone=1
///   native: flutter run --dart-define=RELAY_URL=https://host --dart-define=CONE=true
///   default http://127.0.0.1:8099, cone off.
void main() => runApp(const TapeBBarsApp());

const String _relayDefine = String.fromEnvironment('RELAY_URL');
const bool _coneDefine = bool.fromEnvironment('CONE');

const _obsidian = Color(0xff05060a);
const _panel = Color(0xff0d1019);
const _ink = Color(0xfff5f7fb);
const _sub = Color(0xffa6adbd);
const _blue = Color(0xff21b7ff);
const _rule = Color(0x29a6bce5);

class TapeBBarsApp extends StatelessWidget {
  const TapeBBarsApp({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
        title: 'Tape B Bars · Flutter',
        debugShowCheckedModeBanner: false,
        theme: ThemeData(brightness: Brightness.dark, scaffoldBackgroundColor: _obsidian, useMaterial3: true),
        home: const ChartPage(),
      );
}

class ChartPage extends StatefulWidget {
  const ChartPage({super.key});
  @override
  State<ChartPage> createState() => _ChartPageState();
}

class _ChartPageState extends State<ChartPage> {
  final _measurer = tb.FlutterTextMeasurer();
  // Phones keep more history in view; laptops get larger candles (same rule as the web demo).
  late final double _spacing = WidgetsBinding.instance.platformDispatcher.views.first.physicalSize.width /
              WidgetsBinding.instance.platformDispatcher.views.first.devicePixelRatio <
          600
      ? 10
      : 14;
  late final tb.ChartController _chart = tb.ChartController(
    text: _measurer,
    clockMs: () => DateTime.now().millisecondsSinceEpoch,
    options: tb.ChartOptions(barSpacing: _spacing),
  );
  tb.RelayFeed? _feed;
  String _tf = '1m';
  bool _cone = false;
  String _status = 'Connecting';
  bool _simulated = false;
  double? _last;

  Uri get _relay => Uri.parse(Uri.base.queryParameters['relay'] ?? (_relayDefine.isNotEmpty ? _relayDefine : 'http://127.0.0.1:8099'));

  @override
  void initState() {
    super.initState();
    // ?cone=1 starts with the expected-move cone on (demos and screenshots).
    if (Uri.base.queryParameters['cone'] == '1' || _coneDefine) _setCone(true);
    _start();
  }

  Future<void> _start() async {
    await _feed?.close();
    _chart.setSeries(tb.SeriesDescriptor(
        symbol: 'BTC/USD', timeframe: _tf, priceFormat: const tb.PriceFormat(precision: 2, minMove: 0.01, usd: true), session: '24x7', hasVolume: false));
    final feed = tb.RelayFeed(
      base: _relay,
      controller: _chart,
      symbol: 'BTC/USD',
      timeframe: _tf,
      onStatus: (s, {bool simulated = false}) => setState(() {
        _status = s;
        _simulated = simulated || _simulated;
      }),
    );
    _feed = feed;
    await feed.start();
    _watchPrice();
  }

  void _watchPrice() {
    Future.doWhile(() async {
      await Future<void>.delayed(const Duration(milliseconds: 250));
      if (!mounted) return false;
      final c = _chart.store?.last()?.c;
      if (c != _last) setState(() => _last = c);
      return true;
    });
  }

  void _setCone(bool on) {
    if (mounted) setState(() => _cone = on);
    _cone = on;
    _chart.setOptions(tb.ChartOptions(barSpacing: _spacing, coneHorizon: on ? 20 : null));
  }

  @override
  void dispose() {
    _feed?.close();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final price = _last == null ? '—' : tb.formatPrice(_last!, const tb.PriceFormat(precision: 2, minMove: 0.01, usd: true));
    return Scaffold(
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 12),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              ClipOval(child: Image.asset('assets/tape-b-icon.png', width: 32, height: 32)),
              const SizedBox(width: 12),
              Text.rich(const TextSpan(children: [
                TextSpan(text: 'Tape '),
                TextSpan(text: 'B', style: TextStyle(color: _blue)),
                TextSpan(text: ' Bars', style: TextStyle(color: _sub, fontStyle: FontStyle.italic)),
              ]), style: const TextStyle(fontFamily: 'serif', fontSize: 24, color: _ink)),
              const Spacer(),
              Text(_simulated ? 'Simulated · $_status' : _status, style: const TextStyle(color: _sub, fontSize: 13)),
            ]),
            const Divider(color: _rule, height: 24),
            Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
              const Text('BTC/USD', style: TextStyle(color: _ink, fontSize: 18, fontWeight: FontWeight.w600)),
              const SizedBox(width: 16),
              Text(price, style: const TextStyle(color: _ink, fontSize: 30, fontWeight: FontWeight.w500, fontFeatures: [FontFeature.tabularFigures()])),
              const Spacer(),
              if (MediaQuery.sizeOf(context).width >= 600)
                const Text('Flutter · same engine contract', style: TextStyle(color: _sub, fontSize: 12)),
            ]),
            const SizedBox(height: 10),
            Row(children: [
              for (final tf in const ['1m', '5m', '15m'])
                Padding(
                  padding: const EdgeInsets.only(right: 6),
                  child: ChoiceChip(
                    label: Text(tf),
                    selected: _tf == tf,
                    onSelected: (_) {
                      setState(() => _tf = tf);
                      _start();
                    },
                    selectedColor: _panel,
                    labelStyle: TextStyle(color: _tf == tf ? _blue : _sub),
                    side: BorderSide.none,
                  ),
                ),
              const Spacer(),
              FilterChip(
                label: const Text('Expected range'),
                selected: _cone,
                onSelected: _setCone,
                selectedColor: _panel,
                labelStyle: TextStyle(color: _cone ? _blue : _sub),
                side: BorderSide.none,
              ),
            ]),
            const SizedBox(height: 10),
            Expanded(
              child: ClipRRect(
                borderRadius: BorderRadius.circular(10),
                child: tb.TapeBBarsChart(controller: _chart),
              ),
            ),
            const SizedBox(height: 8),
            const Text('Drag to move through time · scroll or pinch to zoom · long-press to inspect · double-tap for live',
                style: TextStyle(color: _sub, fontSize: 12)),
          ]),
        ),
      ),
    );
  }
}
