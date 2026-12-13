# 04 · Public API

The contract is `ChartApi` in `packages/core/src/api.ts`. It is implemented by `createChart` (browser), `createHeadlessChart` (Node and workers) and, later, a Flutter widget.

## Design rules

1. **Data in, events out.** No method returns internal arrays or store references. Callers cannot mutate chart state behind its back, and the internals stay free to change.
2. **Never throws on bad data.** Invalid bars and ticks are dropped and counted in `stats`. Programmer errors, such as an invalid timeframe string, throw `RangeError` synchronously at the call site.
3. **Order-free.** Calling `pushTicks` before `setHistory` is fine. So is `resize` before data, or anything after `destroy()` (a no-op).
4. **Coalesced.** No call paints synchronously. Any number of calls within a frame produce one paint.
5. **One screen.** If a method needs a paragraph to explain, it is the wrong method.

## Surface

```ts
const chart = createChart(container, { theme: "dark", timeZone: "America/New_York", wheel: "modifier" });

chart.setSeries({ symbol: "BTC/USD", timeframe: "1m", session: "24x7",
                  priceFormat: { precision: 2, minMove: 0.01 }, hasVolume: false });
chart.setHistory(bars);                 // Bar[]: any order; validated, sorted, deduped
chart.pushTicks([{ ts, p, seq }]);      // live; duplicates and out-of-order are safe
chart.pushBars([{ bar, authority: "final" }]);
chart.prependHistory(olderBars, { exhausted: false });
chart.markCoverage(from, to);           // empty slots in range become "confirmed-empty"
chart.setFeedState("reconnecting");
chart.setTimeframe("5m");               // anchored switch; then setHistory(bars5m)
chart.resize();                         // automatic via ResizeObserver; manual for odd embeds
chart.goLive(); chart.fitAll();

const off = chart.on("crosshair", ({ time, bar, price, gap }) => { /* ... */ });
chart.on("needHistory", ({ before, suggestedCount }) => fetchOlder(before, suggestedCount));
chart.on("measure", (m) => console.log(`${m.zScore.toFixed(1)}σ`));

off();
chart.destroy();                        // releases everything; idempotent
```

### Two integration levels

- **Low level (above).** The integrator owns the transport and pushes data. This is what a judge's test harness uses: no network needed, every edge case scriptable.
- **High level (WS6), `connectFeed(chart, { url, historyUrl })`.** Wires the relay protocol, the feed state machine, resync and lazy history to a chart. Returns `{ close() }`. It is built only on the public API above. That proves the low-level API is sufficient.

## Embedding

| Context | How | Example (WS9) |
|---|---|---|
| TypeScript / ESM | `import { createChart } from "@tape-b-bars/canvas"` | `apps/demo/examples/esm.html` |
| Plain script tag | `<script src="tape-b-bars.iife.js">`, then `TapeBBars.createChart(el)` | `apps/demo/examples/script-tag.html` |
| Embedded view / iframe | Same bundle inside an iframe. Wheel defaults to `modifier` so the host page still scrolls | `apps/demo/examples/iframe.html` |
| Mobile WebView | Same bundle. `touchScroll: "vertical"` lets page scroll coexist with horizontal pan and pinch | `apps/demo/examples/mobile.html` |
| Headless (Node, worker) | `createHeadlessChart(host, opts)` returns the same API plus `scene()` for snapshot tests | `packages/core/test/headless.test.ts` (WS4) |

## Input mapping (canvas host → intents)

| Gesture | Desktop | Touch | Intent |
|---|---|---|---|
| Pan | Drag | One-finger horizontal drag | `panBy`, then `fling` on release |
| Zoom | Wheel (or ctrl/cmd + wheel when `wheel: "modifier"`), trackpad pinch | Two-finger pinch at midpoint | `zoomAt` |
| Inspect | Hover | Long-press (350 ms), then drag | `hover` / `hoverEnd` |
| Scale price | Drag on price axis | Vertical drag on price axis | `scalePrice` |
| Reset | Double-click plot or axis | Double-tap | `resetPrice` / `fitAll` |
| Live edge | `End` key, "Live ›" button | Button | `goLive` |
| Keyboard | ←/→ pan, +/− zoom, Home/End | – | `panBy` / `zoomAt` / `goLive` |
| Ruler (D2) | Shift + drag | Two-finger long-press, then drag | Overlay-only state |

## Not frozen yet (decide in the owning workstream)

- **Plugin seam (WS4).** Likely `chart.addLayer({ id, layer: "base" | "overlay", build(ctx) => Primitive[] })`, so the EMA example and D1/D2 use the same seam as third parties.
- **Display-list encoding (WS4/WS5).** Objects vs packed command buffer (Q4).
- **Exact `setTimeframe` sequencing** when history for the new timeframe arrives late (WS3, Q8).
