# ADR 0005 · Render on demand, two layers, coalesced frames

**Status:** Accepted · 2026-12-13

## Context
"No flicker, memory leaks, or layout jumps" at about 1 event per second per symbol. The prior engine flashed on resize (backing store cleared in one task, repainted in another) and ran a permanent countdown interval.

## Decision
Dirty flags per layer (`base`, `overlay`), one pending frame at most, clear-and-repaint of a layer only inside a frame callback, resize applied inside the frame. No idle loop. Layout hysteresis for axis widths and autoscale.

## Alternatives considered
| Option | Why rejected |
|---|---|
| Continuous rAF loop | Burns battery on mobile; makes leak tests ambiguous |
| One canvas | Crosshair motion would repaint 2,000 candles at pointer rate |
| Three or more canvases (grid, series, axes, overlay) | Marginal gains, more DPR and sizing code, more to port. Revisit if the benchmark says so |
| Dirty-rectangle partial repaint | Complex invalidation for little gain at our scene sizes |

## Consequences
Idle charts cost nothing. A tick costs one base-layer build. Pointer motion costs one overlay build.
