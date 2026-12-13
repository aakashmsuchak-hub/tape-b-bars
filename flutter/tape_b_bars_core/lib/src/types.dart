/// Core data contracts (packages/core/src/types.ts). Units are fixed:
/// bar time `t` = Unix seconds (int), event time `ts` = Unix ms, volume NaN = "no volume".
library;

class Bar {
  const Bar({required this.t, required this.o, required this.h, required this.l, required this.c, required this.v});
  final int t;
  final double o, h, l, c;

  /// `double.nan` when the source provides no volume.
  final double v;

  @override
  String toString() => 'Bar($t, $o, $h, $l, $c, $v)';
}

/// A single price observation. Ordering key is (ts, seq, p, size).
class Tick {
  const Tick({required this.ts, required this.p, this.size, this.seq, this.id});
  final int ts;
  final double p;
  final double? size;
  final int? seq;
  final String? id;
}

enum BarAuthority { finalBar, snapshot }

class BarUpdate {
  const BarUpdate({required this.bar, required this.authority, this.asOf, this.cutoff});
  final Bar bar;
  final BarAuthority authority;

  /// Snapshot: required observation time. Final: optional source revision.
  final int? asOf;

  /// Snapshot only: latest source event it is guaranteed to include.
  final int? cutoff;
}

/// Provenance bit flags (types.ts BarFlag).
abstract final class BarFlag {
  static const int none = 0;
  static const int finalBar = 1 << 0;
  static const int snapshot = 1 << 1;
  static const int ticks = 1 << 2;
  static const int revised = 1 << 3;
  static const int conflict = 1 << 4;
}

class BarCell extends Bar {
  const BarCell({
    required super.t,
    required super.o,
    required super.h,
    required super.l,
    required super.c,
    required super.v,
    required this.flags,
  });
  final int flags;

  BarCell withFlags(int f) => BarCell(t: t, o: o, h: h, l: l, c: c, v: v, flags: f);
}

class IngestStats {
  int ticksApplied = 0;
  int ticksDuplicate = 0;
  int ticksIgnoredFinal = 0;
  int ticksLateDropped = 0;
  int ticksInvalid = 0;
  int barsApplied = 0;
  int barsInvalid = 0;
  int staleDropped = 0;

  IngestStats copy() => IngestStats()
    ..ticksApplied = ticksApplied
    ..ticksDuplicate = ticksDuplicate
    ..ticksIgnoredFinal = ticksIgnoredFinal
    ..ticksLateDropped = ticksLateDropped
    ..ticksInvalid = ticksInvalid
    ..barsApplied = barsApplied
    ..barsInvalid = barsInvalid
    ..staleDropped = staleDropped;

  Map<String, int> toJson() => {
        'ticksApplied': ticksApplied,
        'ticksDuplicate': ticksDuplicate,
        'ticksIgnoredFinal': ticksIgnoredFinal,
        'ticksLateDropped': ticksLateDropped,
        'ticksInvalid': ticksInvalid,
        'barsApplied': barsApplied,
        'barsInvalid': barsInvalid,
        'staleDropped': staleDropped,
      };
}

enum GapKind { missing, pending, absentInSource, noTrades }

enum FeedState { idle, connecting, live, stale, reconnecting, resyncing, closed }

class PriceFormat {
  const PriceFormat({required this.precision, required this.minMove, this.usd = false});
  final int precision;
  final double minMove;

  /// Dollar formatting with thousands separators (the demo's USD pairs).
  final bool usd;
}

class SeriesDescriptor {
  const SeriesDescriptor({
    required this.symbol,
    required this.timeframe,
    required this.priceFormat,
    required this.session,
    required this.hasVolume,
    this.staleAfterMs,
  });
  final String symbol;
  final String timeframe;
  final PriceFormat priceFormat;
  final String session;
  final bool hasVolume;
  final int? staleAfterMs;
}
