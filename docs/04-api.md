# 04 · Public API

The contract is `ChartApi` in `packages/core/src/api.ts`. It is implemented by `createChart` (browser), `createHeadlessChart` (Node and workers) and, later, a Flutter widget.

## Design rules

1. **Data in, events out.** No method returns internal arrays or store references. Callers cannot mutate chart state behind its back, and the internals stay free to change.
2. **Every data call names its series.** `setSeries` and `setTimeframe` return a `SeriesKey`. Data for any other key is dropped and counted. Async responses can arrive in any order without corrupting the visible series.
3. **Replacement is explicit.** `replaceHistory` resets. `mergeHistory` merges and keeps live ticks, so the normal initial load (ticks already flowing when history arrives) loses nothing.
4. **Never throws on bad data.** Invalid bars and ticks are dropped and counted in `stats`. Programmer errors, such as an invalid timeframe string, throw `RangeError` at the call site.
5. **Coalesced.** No call paints synchronously.
6. **One screen.** If a method needs a paragraph to explain, it is the wrong method.

## Surface

```ts
const chart = createChart(container, { theme: "dark", timeZone: "America/New_York", wheel: "modifier" });

let key = chart.setSeries({ symbol: "BTC/USD", timeframe: "1m", session: "24x7",
                            priceFormat: { precision: 2, minMove: 0.01 }, hasVolume: false });

chart.on("needData", async ({ key, series, from, to, reason }) => { // initial, scroll-back, gap, late-ticks, reconnect
  const clearPending = chart.markPending(key, from, to);
  try {
    const page = await fetchHistory(series.symbol, series.timeframe, from, to); // { bars, asOf, coverage, absentMeans }
    chart.mergeHistory(key, page);                                             // stale keys are rejected by the chart
  } finally {
    clearPending();                                                            // clears pending state on failed/aborted fetch
  }
});

socket.onTick = (t) => chart.pushTicks(key, [t]);                 // duplicates and out-of-order are safe
chart.setTransportState("live");
chart.setSourceStatus({ simulated: false, marketOpen: true });

key = chart.setTimeframe("5m");                                   // anchored switch; emits needData("initial")

chart.on("crosshair", ({ bar, gap, revision, pending }) => { /* ... */ });
chart.on("status", ({ transport, freshness, quoteAgeMs, simulated }) => { /* ... */ });
const d = chart.digest(key, from, to);                            // { bars, missingSlots, revised, hash, ... }

chart.replaceHistory(key, bars);                                  // explicit reset (test harnesses)
chart.destroy();                                                  // emits "destroy", then releases everything
```

### Volatility analysis (σ ruler + expected-move cone, ADR 0016)

```ts
chart.setOptions({ tool: "measure" });                    // σ ruler: drag to measure; emits "measure"
chart.setOptions({ cone: true });                         // expected-move cone, 20 slots ahead
chart.setOptions({ cone: { horizon: 50 } });              // longer look-ahead (2–500 slots, session time)
chart.setOptions({ cone: { anchorTime: t, horizon: 30 } });   // pin to a past bar; first 2σ breach is marked
chart.setOptions({ cone: { withRuler: false } });         // live cone only, no cone under the ruler
chart.setOptions({ cone: false });
```

### Two integration levels

- **Low level (above).** The integrator owns the transport and pushes data. This is what a judge's test harness uses: no network needed, every edge case scriptable.
- **High level, `connectFeed(chart, { streamUrl, historyUrl })` (WS6).** Answers `needData`, drives the state machine and resyncs. It is built only on the public API, which proves that API is sufficient. **Ownership is one-way:** the connection owns its socket, timers and fetches, and closes itself on the chart's `destroy` event. `connection.close()` never destroys the chart.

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
- **Placeholder while new-timeframe history loads** (WS3, Q8). Correctness is settled by series keys; only the visual is open.

## Market analysis (ADR 0014)

ChartOptions accepts ma50, ma200 and levels switches, a panel (none, rsi, macd, volume or flow), and lines with two time/price anchors. The host may enable a tool (move, measure or trend), provide onTrend for completed lines and onReadout for the current symbol's latest price, previous close and sample count. Times are UTC seconds. Lines are scoped by the integrator to the current series. Supply priceFormat.usd to group and format USD labels with cents. The default remains instrument precision.

### Agent Lens

With `levels: true`, `onAnalysis(marks)` receives derived support, resistance, trend and range marks for the visible view. Filter drawings with `levelKinds`. A mark has price/time anchors, kind, evidence timestamps in seconds and a short explanation. It is an observation, never an order.

The optional same-origin relay bridge accepts a derived snapshot via POST /v1/lens and returns separate private owner and pairing capabilities. POST /mcp supports JSON-RPC initialize, notifications/initialized, tools/list, tools/call for read_chart and mark_chart with a pairing token. The latter selects candidate kinds and supplies a reason. GET /v1/lens with the owner bearer retrieves the choice. DELETE revokes the session. Sessions expire within five minutes. No credentials in URLs.
