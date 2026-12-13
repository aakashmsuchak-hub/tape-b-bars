# ADR 0006 · Inject clock, scheduler, text measurement and time zones

**Status:** Accepted · 2026-12-13

## Context
Core must run in Node, browsers and (later) Dart. Judges will test that `destroy()` cleans up every loop and timer.

## Decision
Core receives a `Host` (`host.ts`): `Clock`, `Scheduler` (frames and timers, with a `pending` count), `TextMeasurer`, `TimeZoneResolver`. Core never calls `Date.now`, `setTimeout`, `requestAnimationFrame`, `Intl` or `Math.random`; the purity script enforces it.

## Alternatives considered
| Option | Why rejected |
|---|---|
| Use globals and polyfill them in tests | Leaks are untestable; Dart has no equivalents with the same names |
| Fixed-width font assumption instead of measurement | Wrong axis widths in proportional fonts, causing layout jumps |

## Consequences
Tests run with manual time (exact backoff, staleness and fling tests). The leak test reads `scheduler.pending` directly.
