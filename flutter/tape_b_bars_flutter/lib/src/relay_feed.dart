import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:tape_b_bars_core/tape_b_bars_core.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

/// Connects a ChartController to the Tape B Bars relay over protocol v1: history over REST, ticks over
/// one WebSocket, reconnect with jittered backoff. Ownership is one-way, as on the web: the feed owns its
/// socket, timer and in-flight requests; close() never touches the chart.
class RelayFeed {
  RelayFeed({required this.base, required this.controller, required this.symbol, required this.timeframe, this.onStatus});

  /// e.g. http://127.0.0.1:8099
  final Uri base;
  final ChartController controller;
  final String symbol;
  final String timeframe;
  final void Function(String status, {bool simulated})? onStatus;

  WebSocketChannel? _ws;
  StreamSubscription<Object?>? _sub;
  Timer? _retry;
  int _attempt = 0;
  bool _closed = false;
  late int _generation;
  final http.Client _http = http.Client();

  Future<void> start() async {
    _generation = controller.generation;
    await _loadHistory();
    _connect();
  }

  Future<void> _loadHistory() async {
    final gen = _generation;
    final nowSec = DateTime.now().millisecondsSinceEpoch ~/ 1000;
    final uri = base.replace(path: '/v1/history', queryParameters: {'sym': symbol, 'tf': timeframe, 'to': '$nowSec', 'limit': '300'});
    try {
      final res = await _http.get(uri);
      if (_closed || res.statusCode != 200) return;
      final body = (jsonDecode(res.body) as Map).cast<String, Object?>();
      final bars = [
        for (final row in (body['bars']! as List))
          () {
            final r = (row as List).cast<Object?>();
            double d(int i) => (r[i]! as num).toDouble();
            return Bar(t: (r[0]! as num).toInt(), o: d(1), h: d(2), l: d(3), c: d(4), v: r[5] == null ? double.nan : d(5));
          }(),
      ];
      controller.mergeHistory(gen, bars, (body['asOf']! as num).toInt());
    } on Object {
      onStatus?.call('History unavailable');
    }
  }

  void _connect() {
    if (_closed) return;
    final wsUri = Uri(scheme: base.scheme == 'https' ? 'wss' : 'ws', host: base.host, port: base.hasPort ? base.port : null, path: '/v1/stream');
    onStatus?.call('Connecting');
    final ws = WebSocketChannel.connect(wsUri);
    _ws = ws;
    ws.sink.add(jsonEncode({'type': 'subscribe', 'syms': [symbol]}));
    _sub = ws.stream.listen(
      (frame) {
        final r = parseServerMessage(frame);
        if (r is! ParseOk) return;
        switch (r.msg) {
          case HelloMsg(:final simulated):
            _attempt = 0;
            onStatus?.call('Live', simulated: simulated);
          case TickMsg(:final sym, :final ts, :final p, :final seq, :final size) when sym == symbol:
            controller.pushTicks(_generation, [Tick(ts: ts, p: p, seq: seq, size: size)]);
          case ResyncMsg():
            _loadHistory();
          default:
            break;
        }
      },
      onDone: _scheduleRetry,
      onError: (Object _) => _scheduleRetry(),
    );
  }

  void _scheduleRetry() {
    if (_closed) return;
    onStatus?.call('Reconnecting');
    final delayMs = (500 * (1 << _attempt.clamp(0, 6))).clamp(500, 30000);
    _attempt++;
    _retry = Timer(Duration(milliseconds: delayMs), () async {
      await _loadHistory(); // backfill the gap; merging is idempotent
      _connect();
    });
  }

  Future<void> close() async {
    _closed = true;
    _retry?.cancel();
    await _sub?.cancel();
    await _ws?.sink.close();
    _http.close();
  }
}
