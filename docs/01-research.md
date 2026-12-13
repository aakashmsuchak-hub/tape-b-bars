# 01 · Research: what matters, where users hit friction, what we build

The brief asks for a focused feature set backed by research, plus at least two capabilities that are missing or awkward elsewhere. This document is the argument.

**Confidence legend.** ✅ verified against official docs during this pass (links below). ◐ well-known behaviour from working experience; re-verify before quoting on stage (tracked as Q1 in [10-open-questions](10-open-questions.md)).

## 1. Benchmark

| Tool | What it does well (worth copying) | Friction relevant to us |
|---|---|---|
| **TradingView Lightweight Charts** | Small, fast Canvas engine. Ordinal time axis. Clean `setData` / `update` split. Plugin API (v4.1+) ◐ | `update()` only edits the newest bar or appends one. Editing older history means calling `setData` with the whole array ✅. Out-of-order or late ticks are the integrator's problem. **No time zone support**: the docs tell you to shift your timestamps by the offset, and warn that offsets change with DST ✅. No visible gap semantics: missing bars are simply absent ◐ |
| **TradingView (full platform)** | Best-in-class interaction feel: wheel zoom anchored at cursor, kinetic pan, axis drag to scale, long-press crosshair on mobile ◐ | Measure tool reports points, %, bars and time, but **not whether a move is unusual for this instrument** ◐. Data delays and revisions are invisible on the candles themselves ◐ |
| **Highcharts Stock** | **Data grouping**: approximates many points into one per `groupPixelWidth`, with an `ohlc` approximation for candles ✅. Ordinal axis removes nights and weekends ✅. Navigator | Heavy and commercially licensed ◐. Grouped points can exceed `gapSize` and the graph disappears ✅. Ordinal vs time-proportional is a global switch: you get either compression or visible gaps, not "compress closed sessions but show missing data" ✅ (implied by the two modes) |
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
| Late, duplicate or out-of-order live updates throw or corrupt | LWC `update()` constraint ✅ | Merge rules are a **set function**: any arrival order, any duplication, same result (ADR 0003, property-tested) |
| Missing data looks like a quiet market | LWC, most libs ◐ | **Slot-based time axis**: closed sessions compress, but a missing in-session bucket keeps its slot and is drawn as a hatched gap (ADR 0002) |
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
- Time zone option. Session dividers. Lazy history loading when panning left (`needHistory` event).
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

**Why it is ours.** It is a direct read of the store's provenance flags (ADR 0003) and the slot calendar's gap ranges (ADR 0002). No other library has these flags because no other library defines merge semantics. It also turns the judging criterion "survives reconnects, duplicates, out-of-order, missing intervals" from an invisible property into something the judges can *see*.

### D2 · σ ruler and expected-move cone (committed)

**Pain.** "Is this move big?" depends on the instrument's current volatility. A 1.2% move is noise in a crypto pair and a shock in a utility stock. TradingView's measure tool answers in points, %, bars and time ◐; volatility-normalised analysis needs scripts and mental arithmetic.

**What it does:**
- **σ ruler.** Drag between two points. The label reads `+1.84%  ·  23 bars  ·  2.4σ  ·  p≈1.6%`. The σ is the EWMA volatility per bar measured *as of the start point*, so the move does not inflate its own yardstick. The z-score is `ln(P₁/P₀) / (σ·√bars)`. The tail probability is labelled as a model output (driftless normal).
- **Expected-move cone.** From the live bar, ±1σ and ±2σ bands projected n slots forward (`P·e^{±kσ√n}`) into the future slots the time axis already reserves. Price outside the 2σ cone is visually unmistakable.

**Why it is ours.** Both reuse one estimator over the store's columns. The cone only works because the slot-based time axis has well-defined *future* slots that respect sessions (a cone over a weekend would be wrong). Cost: about 150 lines of math in core plus two scene layers.

**Honesty constraints.** σ needs at least 30 returns, otherwise it shows "insufficient data". Gap slots contribute no return. The tooltip names the model.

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
