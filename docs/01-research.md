# 01 · Research: what matters, where users hit friction, what we build

The brief asks for a focused feature set backed by research, plus at least two capabilities that are missing or awkward elsewhere. This document is the argument.

**Confidence legend.** ✅ verified against official docs during this pass (links below). ◐ well-known behaviour from working experience; re-verify before quoting on stage (tracked as Q1 in [10-open-questions](10-open-questions.md)).

## 1. Benchmark

| Tool | What it does well (worth copying) | Friction relevant to us |
|---|---|---|
| **TradingView Lightweight Charts** (v5.4.0, source checked) | Small, fast Canvas engine. Ordinal time axis. Clean `setData` / `update` split. Plugin API ◐ | `update(bar)` appends or replaces the newest point and throws `Cannot update oldest data` for older times. `update(bar, historicalUpdate: true)` edits an **existing** older point, but throws for a point that does not exist, so a late bar for a missing interval still needs a full `setData` ✅ ([iseries-api.ts](https://github.com/tradingview/lightweight-charts/blob/master/src/api/iseries-api.ts), [data-layer.ts](https://github.com/tradingview/lightweight-charts/blob/master/src/model/data-layer.ts)). `WhitespaceData` (time without values) renders gaps, but the **integrator** must detect missing intervals and insert them ✅ ([data-consumer.ts](https://github.com/tradingview/lightweight-charts/blob/master/src/model/data-consumer.ts)). **No time zone support**: the docs say to shift timestamps, and warn that DST breaks fixed offsets ✅. No notion of provenance (live-built vs final, revised, pending) ◐ |
| **TradingView (full platform)** | Best-in-class interaction feel: wheel zoom anchored at cursor, kinetic pan, axis drag to scale, long-press crosshair on mobile ◐ | Measure tool reports points, %, bars and time, but **not whether a move is unusual for this instrument** ◐. Data delays and revisions are invisible on the candles themselves ◐ |
| **Highcharts Stock** | **Data grouping**: approximates many points into one per `groupPixelWidth`, with an `ohlc` approximation for candles ✅. Ordinal axis removes nights and weekends ✅. **Broken axis**: explicit `breaks` compress configured closed periods on a time axis, and `gapSize` breaks lines where data is missing ✅ ([BrokenAxis.ts](https://github.com/highcharts/highcharts/blob/master/ts/Core/Axis/BrokenAxis.ts)). Navigator | Heavy and commercially licensed ◐. Grouped points can exceed `gapSize` and the graph disappears ✅. Breaks are **configured** by the integrator per session; there is no reconciliation of a live stream, and no record of which bars were revised or repaired ◐ |
| **ECharts** | Broad chart vocabulary. `dataZoom` component. Large-data modes ◐ | Big bundle. Financial interactions are generic, not trader-grade ◐ |
| **amCharts** | Polished defaults, rich stock-chart UI ◐ | Commercial. DOM-heavy, large ◐ |
| **uPlot** | Raw speed and tiny size. Columnar data model (arrays of columns) ◐ | Candles via plugin. Streaming means calling `setData` again. No trading interaction model ◐ |
| **D3** | Scales and tick generation are the reference design (`nice()`, time ticks at calendar boundaries) ◐ | A toolkit, not a chart. SVG does not scale to 100k marks ◐ |

### What we copy, deliberately

1. **Columnar data plus pixel-driven aggregation** (uPlot's layout, Highcharts' grouping idea). One min/max bucket per pixel column when zoomed out. Candles never alias.
2. **Ordinal compression of closed-market time** (LWC, Highcharts). Overnight and weekend whitespace is noise on intraday charts.
3. **TradingView's interaction grammar**: wheel or pinch zoom anchored at the pointer, drag to pan with inertia, price-axis drag to scale, double-click to reset, long-press crosshair on touch. Users already have the muscle memory. Inventing new gestures is friction.
4. **D3's tick philosophy**: ticks at "nice" numbers and calendar boundaries, with larger boundaries (day over hour) taking precedence.

## 2. Friction we will design out

| Friction | Seen in | Our answer |
|---|---|---|
| Late, duplicate or out-of-order live updates need integrator code | LWC: `update()` throws for older times unless `historicalUpdate`, which only edits existing points ✅ | Merge rules are a **set function**: any arrival order, any duplication, same result, including bars that did not exist yet (ADR 0003, property-tested against an independent oracle) |
| Missing data looks like a quiet market unless the integrator marks it | LWC whitespace and Highcharts breaks and `gapSize` can *draw* gaps once told where they are ✅ | **Slot-based time axis** derives expected slots from the session calendar, so gaps are **detected**, not declared. Closed sessions compress; a missing in-session bucket keeps its slot and is drawn as a gap (ADR 0002) |
| Time zones handled by shifting data | LWC ✅ | Data stays UTC. Display zone is an option, resolved per timestamp through a host `TimeZoneResolver` (Intl on web) |
| Charts hijack page scroll in embedded contexts | Common wheel and touch default ◐ | Embedded default: modifier-plus-wheel zooms and plain wheel scrolls the page; on touch, vertical swipes scroll the page and horizontal drags pan (`touch-action: pan-y`) |
| Axis width jitters as prices tick, so the plot shifts sideways | Common ◐ | Axis width grows immediately and shrinks only after a stable period (hysteresis) |
| Timeframe switch throws away your place | Common ◐ | Anchored switch: the time under the crosshair (or viewport centre) stays at the same x; the old bar's span is briefly highlighted |
| Stale feed looks live | Common ◐ | Feed state machine drives visible state: last-price line dashes and an age label appears when stale |

## 3. Core feature set: built reliably, not broadly

**In:**
- Candles, line, area and volume. The volume pane is hidden, not drawn empty, when the feed has none (Twelve Data crypto and forex have none).
- Linear, log and percent price scales. Autoscale with manual override.
- Pan, zoom, kinetic fling, pinch, keyboard (arrows, +/−, Home/End), double-click reset.
- Crosshair with OHLC readout. The magnet snaps to OHLC. Inspection works on touch via long-press.
- Follow-live with right whitespace. A "Live ›" button appears when you scroll away.
- Last-price line with bar-close countdown.
- Timeframe switching with anchoring.
- Time zone option. Session dividers. Lazy history loading when panning left (`needData` event with a series key).
- Live state badge (live, stale, reconnecting, resyncing, simulated).

**Out, and why:**
- **Drawing tools.** Large surface (hit-testing, editing, persistence) and not asked for. Shipping them half-built is exactly what the brief warns against. The overlay layer and plugin seam leave room later.
- **Indicator library.** Commodity, and every integrator wants different ones. We ship **one** overlay (EMA) through the public plugin seam to prove the seam works, not a catalogue.
- **Multiple panes beyond volume, and compare-symbol overlays.** Valuable, but they multiply layout and scale logic. Deferred until the core is rock-solid.
- **WebGL.** Canvas2D with LOD meets the budget at the brief's data rates. WebGL would cost portability (Flutter's canvas is the analogue of Canvas2D, not WebGL) and complexity. Revisit only if the benchmark fails.
- **SVG output.** Possible later from the display list, but not needed for the brief.

## 4. Beyond standard tools: the two (plus one) differentiators

Selection test for a differentiator: (a) it solves a real analytical or visual pain point, (b) it is missing or awkward in TradingView, (c) it **falls out of our engine's own data** rather than being bolted on, and (d) it is demonstrable in under 20 seconds.

### D1 · Integrity overlay: "honest tape" (committed)

**Pain.** A candle chart shows a confident picture even when the data underneath is incomplete, revised or stale. A trader looking at a quiet flat stretch cannot tell "nothing traded" from "we lost the feed for 40 seconds". A backtest built on tick-derived bars silently disagrees with the vendor's final bars.

**What it shows:**
- **Gaps.** Missing in-session buckets are hatched. Pending backfill is shown animated. Confirmed-empty buckets (backfill said "no trades") are drawn as a thin flat tick in a muted colour: honest, not alarming.
- **Revised bars.** When a final bar disagrees with the bar we built from ticks, the bar gets a small marker. Hover it to see "live-built" vs "final" OHLC side by side.
- **Staleness.** The last-price line turns dashed with "12 s old" when the feed goes quiet. The live state badge reads stale, reconnecting or resyncing.
- **Ingest ledger** (in the demo's console): applied, duplicate, late-dropped and invalid counts.

**Why it is ours, stated precisely.** Other tools can *draw* a gap or *replace* a bar once the integrator has worked out what happened. None of the tools we checked *works it out*. Here, detection (expected slots vs stored bars), repair (needData → mergeHistory with series keys), and explanation (provenance flags plus live-built vs final OHLC in the crosshair) are one engine feature. It reads the store's flags (ADR 0003) and the calendar's gap ranges (ADR 0002). We do not claim nobody else could build it; we claim it is integrated and automatic here, and integrator code everywhere else.

**What the same workflow costs elsewhere** (for the demo's comparison beat):

| Step | Lightweight Charts v5 | Highcharts Stock | Tape B Bars |
|---|---|---|---|
| Notice a missing minute | Integrator compares expected vs received times | Integrator, or configured `gapSize` | Automatic (calendar slots) |
| Show it | Insert `WhitespaceData` | `breaks` / `gapSize` | Automatic hatch, labelled by gap kind |
| Repair with a late bar | `setData` (the point did not exist, so `historicalUpdate` throws) | Replace series data | `mergeHistory(key, page)`; live ticks kept |
| Show what changed | Not supported; integrator keeps a copy | Not supported | Revised marker; live-built vs final OHLC on hover |
| Reject a stale response after a timeframe switch | Integrator bookkeeping | Integrator bookkeeping | Series keys reject it and count it |

**Lead the demo with it.** The question it answers is "can I trust this candle?". It is shown on the main chart, not only in a diagnostics console.

### D2 · Volatility analysis: σ ruler and expected-move cone (committed; ADR 0016)

**Pain.** "Is this move big?" depends on the instrument's current volatility. A 1.2% move is noise in a crypto pair and a shock in a utility stock. TradingView's measure tool answers in points, %, bars and time ◐; volatility-normalised analysis needs scripts and mental arithmetic.

**σ ruler (committed).** Drag between two points. The label reads `+1.84%  ·  23 bars  ·  2.4σ`, plus `· 2 gaps` when the span has empty slots.
- **Close to close.** σ is the EWMA volatility per bar from *completed* bars up to and including the start point, never the forming bar and never anything after the start. The question it answers is "was this move unusual given what was known then?"
- **Edge cases are statuses, not numbers:** `insufficient data` (< 30 returns), `zero volatility`, `same slot`.
- **No probability.** A move the user picked after the fact is a selected sample, so a tail probability would not be calibrated. The first draft had one; we dropped it.

**Expected-move cone (committed, ADR 0016).** The prospective half of the same feature, from the same σ: driftless lognormal ±1σ and ±2σ bands (`P·e^{±kσ√n}`) over session slots. It follows the last completed bar, or is pinned to a past bar so later closes can visibly breach the original forecast. While measuring, a cone is drawn from the ruler's start, so the ruler's z-score is visible as a position between the bands. Neutral silver, flat median, "no drift assumed" on screen: uncertainty, never direction.

**Why it is ours.** Both use one estimator over the store's closes and the calendar's slots. Cost: about 150 lines of math in core plus scene layers.

### D3 · Anchored timeframe switch with span highlight (stretch, ships if WS3 is on time)

**Pain.** You spot something on the 1h chart, switch to 5m to inspect it, and the chart jumps to the live edge. You have to find the moment again.

**What it does.** On switch, the time under the crosshair (or viewport centre) keeps its x position. The hovered 1h bar's span is drawn as a soft band across its twelve 5m bars for about 1.5 s.

**Why it is only a stretch.** It is mostly UX polish on top of the viewport reducer, not new analytics. Valuable, but D1 and D2 carry the originality claim.

### Considered and rejected

| Idea | Why not |
|---|---|
| Intrabar "tick path" lens (which came first, the high or the low) | Genuinely useful for stop and target realism, but it needs retained tick paths, and Twelve Data's price stream is whole-second and sparse. Without dense trades the lens would mostly be empty: not honest enough to demo |
| AI / agent-readable chart brief | Already built in the owner's prior entry. Out of scope for a charting-library brief, and would dilute the focus |
| Volume profile | Commodity in TradingView, and Twelve Data has no crypto or forex volume, so it would be empty for the weekend demo |
| Minimap / navigator | Exists in Highcharts. Adds layout complexity. Not original |
