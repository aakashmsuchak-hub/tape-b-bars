# ADR 0017 · A shipped Flutter port, verified by the shared fixtures

**Status:** Accepted · 2026-12-13

## Context
The brief asks for a library that "ports cleanly to mobile (e.g. Flutter)". The foundation made that claim through architecture (ADR 0001, 0006) and language-neutral fixtures. The owner asked for the Flutter portion to be addressed directly.

## Decision
- **Two Dart packages.** `tape_b_bars_core` is pure Dart with no Flutter dependency. `tape_b_bars_flutter` is the host. The split mirrors `@tape-b-bars/core` and `@tape-b-bars/canvas`.
- **Port line for line, then verify with the TypeScript fixtures rather than new Dart-only tests.** Same JSON, same expectations: series, calendars, scales, viewport and analytics.
- **Paint the display list, nothing else.** The Flutter painter takes the same primitives as the Canvas2D painter, so a scene built by either engine can be painted by either host. A parity test paints a TypeScript-exported scene in Flutter and checks the pixels.
- **Scope the scene builder** to the core picture: candles, grid, axes, gaps, cone, last price and crosshair. Studies and diagnostics cards follow later (docs/porting-flutter.md).

## Alternatives considered
| Option | Why rejected |
|---|---|
| Run the TypeScript core in a JS engine inside Flutter | Two runtimes, a bridge on every frame, and no native Dart API for integrators. Defeats "ports cleanly" |
| Code generation from TypeScript to Dart | Tooling risk; the core is small and plain enough to port by hand, and fixtures catch drift |
| Dart-only tests | Would prove Dart is self-consistent, not that it matches the web engine |

## Consequences
- Every fixture added for TypeScript automatically tests Dart (CI runs both).
- The port found a real web bug (inverted candle colours) and a web-compilation hazard (64-bit integer sentinels). Both are fixed.
