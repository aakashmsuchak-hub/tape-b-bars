# Porting to Flutter

The brief: "ports cleanly to mobile (e.g. Flutter) later". We do not ship a port. We make one mechanical.

## What ports, and to what

| TypeScript (core) | Dart | Notes |
|---|---|---|
| `interface Bar { t, o, h, l, c, v }` | `final class Bar { final int t; final double o, h, l, c, v; }` | `t` fits in a Dart `int`; `v` uses `double.nan` |
| `Float64Array` columns | `Float64List` (`dart:typed_data`) | Same growth-by-doubling |
| Discriminated unions (`Intent`, `Primitive`, `ServerMsg`) | `sealed class` + `switch` pattern matching (Dart 3) | One-to-one |
| `#private` fields | `_private` fields | |
| `Date.UTC` in `time/timeframe.ts` | `DateTime.utc(...).millisecondsSinceEpoch ~/ 1000` | The only date API core uses |
| `Host.clock` | `Clock` backed by `DateTime.now()` | |
| `Host.scheduler.requestFrame` | `SchedulerBinding.instance.scheduleFrameCallback` | Return a cancel closure |
| `Host.scheduler.setTimer` | `Timer` | |
| `Host.text.measure` | `TextPainter.layout().width`, cached | |
| `Host.timeZones` | `package:timezone` | Core never calls Intl; same seam |
| `Scene` → Canvas2D painter | `CustomPainter.paint(Canvas, Size)` iterating primitives | About 200 lines either way |
| DOM pointer, wheel and touch → `Intent` | `GestureDetector` / `Listener` (scale, pan, long-press) → `Intent` | Reducer unchanged |

## Why this works

1. **Core has no platform calls.** CI proves it (no DOM lib in tsconfig, plus the purity script).
2. **Every rule is data-specified.** `fixtures/conformance/**` is JSON. A Dart test runner loads the same files and asserts the same results. If the Dart port passes the fixtures, it behaves identically: no reading TypeScript to guess intent.
3. **The renderer contract is a display list of nine primitive kinds**, all of which map to Flutter `Canvas` calls (`drawRect`, `drawLine`, `drawPath`, `drawParagraph`, `clipRect`). The hatch is a clipped set of lines.
4. **Numbers are explicit.** Seconds vs milliseconds, NaN volume, CSS px vs device px: all fixed in `types.ts` and [03-data-contracts](03-data-contracts.md) §1.

## Suggested port order

`types` → `time/timeframe` → `series/resolve` + store (run series fixtures) → calendars and scales (run their fixtures) → viewport reducer → scene → painter. The first three steps are about a day and prove the approach.
