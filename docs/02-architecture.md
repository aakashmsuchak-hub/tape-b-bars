# 02 · Architecture

## 1. One diagram

```
          ┌──────────────── @tape-b-bars/core  (pure TS, no DOM, no deps) ────────────────┐
          │                                                                              │
 wire ──▶ │  feed/protocol ──▶ series/store ──────────┐                                  │
 (JSON)   │  feed/session (state machine)  │          │                                  │
          │                                │ ChangeSet│                                  │
          │                                ▼          ▼                                  │
          │                         time/calendar ─▶ scale/{time,price} ─▶ scene/build ──┼──▶ Scene
 intents ─┼──▶ state/viewport (pure reducer) ───────────┘        ▲                       │   (display list)
          │                                       analytics (σ, cone, gaps)              │
          └────────────────────────────▲───────────────────────────────────────────────┘
                                       │ Host: Clock · Scheduler · TextMeasurer · TimeZoneResolver
          ┌────────────────────────────┴──────── @tape-b-bars/canvas (browser host) ────────────┐
          │ DOM input ─▶ intents     ResizeObserver     counting Scheduler (rAF, timers)       │
          │ Canvas2D painter (Scene ─▶ base + overlay canvases, DPR-aware)     createChart()   │
          └────────────────────────────────────────────────────────────────────────────────────┘
          ┌──────── apps/relay (Node) ────────┐      ┌──────── apps/demo ─────────────────────┐
          │ holds TWELVE_DATA key · REST+WS   │ ───▶ │ live chart · chaos console · embeds    │
          │ normalise · seq · replay ring     │ JSON │ leak meter · invariant monitor         │
          └───────────────────────────────────┘      └────────────────────────────────────────┘
```

A Flutter port replaces only the bottom-left box: a `CustomPainter` for the display list, `GestureDetector` → intents, and a `Ticker` scheduler. Core is ported line for line to Dart and verified against the same JSON fixtures ([porting-flutter](porting-flutter.md)).

## 2. Packages

| Package | Responsibility | May depend on | Must not |
|---|---|---|---|
| `packages/core` | Data reconciliation, calendars, scales, viewport reducer, scene building, feed state machine, analytics | Nothing (ES2022 only) | Touch DOM, timers, `Date.now`, `Math.random`, `Intl`, network. CI enforces this (`scripts/check-core-purity.mjs`, and the tsconfig has no DOM lib) |
| `packages/canvas` | Browser host and `createChart` | core | Contain chart math (it translates and paints, nothing else) |
| `apps/relay` | Twelve Data custody, normalisation, seq, replay ring, history REST | core (protocol types), `ws` | Leak the API key. Serve unbounded queries |
| `apps/demo` | Hosted demo, chaos console, embed examples, leak meter | canvas, core | Reach into chart internals (it uses the public API only, which proves the API) |

## 3. Core modules

| Module | Owns | Key types |
|---|---|---|
| `series/` | Bar storage per (symbol, timeframe). The merge rules. Ingest stats. LOD pyramid | `SeriesStore`, `BarCell`, `ChangeSet`, `resolveBucket` (spec) |
| `time/` | Timeframe arithmetic, session calendars, slot mapping | `Timeframe`, `SlotCalendar` |
| `scale/` | Slot ↔ x, price ↔ y, tick generation, label formatting | `TimeScale`, `PriceScale`, `AxisTick` |
| `state/` | Viewport and inspection state. Pure `reduce(state, intent)` | `ViewportState`, `Intent` |
| `scene/` | Layout (plot, axes, panes) and display-list building per layer | `Scene`, `Primitive` |
| `feed/` | Wire protocol parsing. Connection state machine (transport-agnostic) | `ServerMsg`, `FeedTransition` |
| `analytics/` | EWMA σ, ruler measurement, cone, gap ranges | `VolatilityEstimate`, `MoveMeasurement`, `ExpectedMoveCone` |

## 4. Data model and memory

- **Columnar storage** (WS1): `Float64Array`s for t, o, h, l, c, v, plus a `Uint8Array` for flags, grown by doubling. One store per (symbol, timeframe) that the integrator materialises. Nothing is retained per bar beyond these columns.
- **Bounded per-event state.** Dedupe identities and tick sets exist only for the newest `retainBuckets` (default 8). Older buckets are compacted to their resolved bar. A 24-hour session of 1 Hz ticks therefore costs eight buckets of tick state, not 86,400 ticks.
- **LOD pyramid.** Min/max levels at ×2 … ×128, updated incrementally at the tail, rebuilt lazily on a mid-history edit. When `barSpacing < 2 px` the scene builder queries the pyramid level that gives at most one bucket per pixel column. A frame therefore never touches more than about `width` buckets, whatever the history length.
- **No raw data outside the instance.** Stores live in `#private` fields of the chart instance. Nothing goes on `window`, in `data-*` attributes or in console output. The DOM contains two canvases and an optional aggregate-only a11y summary ([03-data-contracts](03-data-contracts.md) §7).

> The first Tape B Bars build (`twelve-data-hackathon`) had a min/max LOD pyramid; we port the idea, not the code (ADR 0010). Its out-of-order path overwrote `close` with any late tick and rebuilt the whole pyramid on every late tick. Our merge rules fix the first problem, and an incremental bucket update fixes the second.

## 5. Frame pipeline: why there is no flicker

```
event (tick / bar / intent / resize)
   │
   ▼
mutate model ── store.applyTicks() → ChangeSet{revision, touched, appended}
   │            viewport = reduce(viewport, intent)
   ▼
invalidate(layer flags)   BASE  ← data, viewport, size, style
   │                      OVERLAY ← hover, ruler, crosshair
   ▼
scheduler.requestFrame()  (at most one pending; coalesces any number of events)
   │
   ▼  on frame
derive: autoscale → scales → visible slots → LOD query
build:  only the invalidated layers → Scene
paint:  host clears and repaints those canvases in the same frame
```

Rules that kill flicker and jumps:

1. **Never clear without repainting in the same frame.** Resize sets the backing-store size *and* repaints inside one rAF callback. The old engine flashed blank on resize because these were split.
2. **No continuous loop.** Idle charts schedule nothing. The countdown label uses a 1 s timer that only invalidates OVERLAY, and only while visible.
3. **Coalescing.** 200 ticks in one frame produce one paint.
4. **Layout hysteresis.** Price-axis width grows immediately and shrinks only after it has stayed smaller for 2 s. While following live, autoscale expands on new extremes and contracts only when the visible range changes because of a pan or zoom, so an idle chart never "breathes".
5. **Viewport stability on data change.** Prepending history shifts the slot origin; the reducer compensates `rightSlot` in the same commit, so the visible candles do not move.

## 6. Lifecycle and cleanup

`createChart` registers every side effect through one disposer list, owned by the instance:

| Resource | Registered via | Released by |
|---|---|---|
| DOM listeners | `addEventListener(..., { signal })` with one `AbortController` | `controller.abort()` |
| ResizeObserver, IntersectionObserver | disposer list | `disconnect()` |
| rAF, timers | counting `Scheduler` | `cancelAll()`; asserts `pending === 0` |
| Canvases | appended into a host-owned wrapper | wrapper removed; canvases sized to 0×0 so GPU memory is freed promptly |
| Event subscribers | `on()` registry | cleared |
| Stores | `#private` fields | dropped references |

`destroy()` is idempotent, and every API method after it is a no-op. The demo's leak meter and the Playwright leak test create and destroy 200 charts and assert that listener counts (via CDP `DOMDebugger.getEventListeners`), pending scheduler callbacks, canvases and retained heap return to baseline ([07-testing](07-testing.md) §4).

## 7. How the differentiators sit on the engine

| Feature | Reads | Adds |
|---|---|---|
| D1 Integrity overlay | `BarCell.flags` (store), gap ranges (calendar vs store), `FeedState` (feed), last event time (clock) | One scene layer: hatches, revision markers, stale price line. Crosshair payload gains `gap` and revision detail |
| D2 σ ruler and cone | Close column (store), slots and future slots (calendar) | `analytics/volatility.ts`, `ruler.ts`, `cone.ts`. Two scene layers. `measure` event |
| D3 Anchored switch | Viewport and calendar of both timeframes | Reducer case. A transient band in the overlay layer |

None of them reaches into the renderer or the DOM. All three would work unchanged in a Flutter host.

## 8. Performance budgets

Defined in [09-acceptance-criteria](09-acceptance-criteria.md). Headline numbers: tick to pixels in ≤ 1 frame; base-layer build ≤ 4 ms at 2,000 visible bars; overlay build ≤ 1 ms; 100k-bar history loads in ≤ 50 ms; bundle (core + canvas) ≤ 40 KB min+gzip.
