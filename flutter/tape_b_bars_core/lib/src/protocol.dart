/// Wire protocol v1 between the relay and any client (packages/core/src/feed/protocol.ts). Never throws.
library;

import 'dart:convert';

const int protocolVersion = 1;

sealed class ServerMsg {
  const ServerMsg();
}

class HelloMsg extends ServerMsg {
  const HelloMsg(this.epoch, this.serverTime, this.heartbeatMs, this.simulated);
  final String epoch;
  final double serverTime, heartbeatMs;
  final bool simulated;
}

class TickMsg extends ServerMsg {
  const TickMsg(this.sym, this.ts, this.p, this.seq, [this.size]);
  final String sym;
  final int ts, seq;
  final double p;
  final double? size;
}

class BarMsg extends ServerMsg {
  const BarMsg({required this.sym, required this.tf, required this.t, required this.o, required this.h, required this.l, required this.c, required this.v, required this.isFinal, this.asOf, this.cutoff});
  final String sym, tf;
  final int t;
  final double o, h, l, c, v;
  final bool isFinal;
  final int? asOf, cutoff;
}

class StatusMsg extends ServerMsg {
  const StatusMsg(this.state, [this.sym, this.reason]);
  final String state;
  final String? sym, reason;
}

class HeartbeatMsg extends ServerMsg {
  const HeartbeatMsg(this.serverTime);
  final double serverTime;
}

class ResyncMsg extends ServerMsg {
  const ResyncMsg(this.sym, this.fromTime);
  final String sym;
  final int fromTime;
}

class ErrorMsg extends ServerMsg {
  const ErrorMsg(this.code, this.message);
  final String code, message;
}

sealed class ParseResult {
  const ParseResult();
}

class ParseOk extends ParseResult {
  const ParseOk(this.msg);
  final ServerMsg msg;
}

class ParseError extends ParseResult {
  const ParseError(this.error);
  final String error;
}

bool _num(Object? x) => x is num && x.isFinite;
bool _int(Object? x) => _num(x) && (x! as num) == (x as num).truncate();
bool _str(Object? x, [int max = 64]) => x is String && x.isNotEmpty && x.length <= max;

const List<String> _upstream = ['live', 'degraded', 'upstream_down', 'market_closed'];

ParseResult parseServerMessage(Object? frame) {
  Object? m = frame;
  if (frame is String) {
    if (frame.length > 65536) return const ParseError('frame too large');
    try {
      m = jsonDecode(frame);
    } on FormatException {
      return const ParseError('invalid json');
    }
  }
  if (m is! Map) return const ParseError('not an object');
  double d(Object? x) => (x! as num).toDouble();
  int i(Object? x) => (x! as num).toInt();
  switch (m['type']) {
    case 'hello':
      if (!_int(m['v']) || !_str(m['epoch']) || !_num(m['serverTime']) || !_num(m['heartbeatMs']) || m['simulated'] is! bool) {
        return const ParseError('bad hello');
      }
      if (i(m['v']) != protocolVersion) return ParseError('unsupported protocol version ${m['v']}');
      return ParseOk(HelloMsg(m['epoch'] as String, d(m['serverTime']), d(m['heartbeatMs']), m['simulated'] as bool));
    case 'tick':
      if (!_str(m['sym']) || !_num(m['ts']) || !_num(m['p']) || !_int(m['seq'])) return const ParseError('bad tick');
      if (m['size'] != null && !(_num(m['size']) && d(m['size']) >= 0)) return const ParseError('bad tick size');
      return ParseOk(TickMsg(m['sym'] as String, i(m['ts']), d(m['p']), i(m['seq']), m['size'] == null ? null : d(m['size'])));
    case 'bar':
      if (!_str(m['sym']) || !_str(m['tf'], 8) || !_int(m['t'])) return const ParseError('bad bar header');
      if (!_num(m['o']) || !_num(m['h']) || !_num(m['l']) || !_num(m['c'])) return const ParseError('bad bar ohlc');
      if (!(m['v'] == null || (_num(m['v']) && d(m['v']) >= 0))) return const ParseError('bad bar volume');
      final authority = m['authority'];
      if (authority != 'final' && authority != 'snapshot') return const ParseError('bad bar authority');
      if (authority == 'snapshot' && !_num(m['asOf'])) return const ParseError('snapshot bar needs asOf');
      if (m['cutoff'] != null && (authority != 'snapshot' || !_num(m['cutoff']))) return const ParseError('bad bar cutoff');
      return ParseOk(BarMsg(
          sym: m['sym'] as String,
          tf: m['tf'] as String,
          t: i(m['t']),
          o: d(m['o']),
          h: d(m['h']),
          l: d(m['l']),
          c: d(m['c']),
          v: m['v'] == null ? double.nan : d(m['v']),
          isFinal: authority == 'final',
          asOf: _num(m['asOf']) ? i(m['asOf']) : null,
          cutoff: _num(m['cutoff']) ? i(m['cutoff']) : null));
    case 'status':
      final state = m['state'];
      if (state is! String || !_upstream.contains(state)) return const ParseError('bad status');
      if (m['sym'] != null && !_str(m['sym'])) return const ParseError('bad status sym');
      if (m['reason'] != null && !_str(m['reason'], 256)) return const ParseError('bad status reason');
      return ParseOk(StatusMsg(state, m['sym'] as String?, m['reason'] as String?));
    case 'hb':
      if (!_num(m['serverTime'])) return const ParseError('bad heartbeat');
      return ParseOk(HeartbeatMsg(d(m['serverTime'])));
    case 'resync':
      if (!_str(m['sym']) || !_int(m['fromTime'])) return const ParseError('bad resync');
      return ParseOk(ResyncMsg(m['sym'] as String, i(m['fromTime'])));
    case 'error':
      if (!_str(m['code']) || m['message'] is! String) return const ParseError('bad error');
      final msg = m['message'] as String;
      return ParseOk(ErrorMsg(m['code'] as String, msg.length > 256 ? msg.substring(0, 256) : msg));
    default:
      return const ParseError('unknown type');
  }
}
