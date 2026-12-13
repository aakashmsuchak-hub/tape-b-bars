# ADR 0004 · Columnar typed-array store with min/max LOD

**Status:** Accepted · 2026-12-13

## Context
"Render only what the current view needs." Zoomed out, 100k bars on a 1,000 px plot means 100 bars per pixel column.

## Decision
Store bars in `Float64Array` columns (WS1). Maintain a min/max pyramid (×2 … ×128, incremental at the tail). The scene builder asks for at most one aggregated bucket per pixel column. Candles below 2 px spacing render as high/low bars from the pyramid.

## Alternatives considered
| Option | Why rejected |
|---|---|
| Array of bar objects | 5–10× memory, GC pressure on live updates |
| Downsample by stride (every nth bar) | Drops spikes: the most important bars visually |
| LTTB downsampling | Good for lines, not defined for OHLC; min/max preserves extremes exactly |

## Consequences
Frame cost is bounded by plot width, not history length (AC-HYG-02). The idea comes from the prior engine (ADR 0010); the implementation is new and incremental.
