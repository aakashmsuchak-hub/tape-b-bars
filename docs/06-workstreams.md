# 06 · Workstreams for parallel coding agents

Each workstream owns a set of paths, codes against contracts that already exist in `packages/core/src`, and has acceptance tests it can run alone. Read `AGENTS.md` before starting.

## Dependency graph and milestones

```
M0 Foundation (this PR): contracts, reference store, fixtures, docs, CI
          │
          ├─ WS1 Series store ──────┐
          ├─ WS2 Calendars & scales ┼─▶ WS4 Scene builder ─▶ WS5 Canvas host ─▶ WS9 Demo
          ├─ WS3 Viewport reducer ──┘                              ▲               ▲
          ├─ WS6 Feed client ─────────────────────────────────────┘               │
          ├─ WS7 Relay (Twelve Data) ─────────────────────────────────────────────┤
          ├─ WS8 Differentiators (math now; scene layers after WS4) ─────────────┤
          └─ WS10 QA harness (fixtures now; e2e after WS5) ──────────────────────┘

M1 Vertical slice   : WS1–WS5 minimal + WS7 history → live candles on screen from the relay
M2 Hardening        : WS6 resync, chaos console, leak tests, mobile input, budgets met
M3 Differentiators  : D1, D2 on screen; D3 if time; demo polish and script
```

Rule of thumb: **M1 by the first checkpoint, even if ugly.** Every later merge must keep the demo working.

## Schedule to the 19:12 deadline (15:12 UTC, Q14)

Scope is held, not widened. Time pressure compresses the order of work, not the architecture.

| UTC | Milestone | Must be true at the end |
|---|---|---|
| 09:30 – 11:30 | **M1 slice** | Live BTC/USD candles from the relay on a Railway preview. Pan, zoom, crosshair. `destroy()` clean. **Ships on `ReferenceSeriesStore`**: it is correct by construction, and at 1 Hz with ≤ 5k bars its speed is ample |
| 11:30 – 13:00 | **M2 hardening** | Feed state machine, resync and backfill; chaos console and convergence check; leak meter; touch and pinch |
| 13:00 – 14:15 | **M3 differentiators** | D1 integrity overlay, D2 σ ruler and cone |
| 14:15 – 14:45 | **Freeze and cut over** | Production switched (ADR 0012); pre-demo checklist; screen recording |
| 14:45 – 15:12 | **Submit** | Repo public; transcripts exported, redacted and uploaded |

**Cut list, in order, if a milestone slips.** Cut from the top; never touch the protected list.
1. The D3 span-highlight animation, the expected-move cone, the EMA plugin example and extra chart modes (line, area). Anchored timeframe switching itself is protected.
2. `us-equity` and `24x5` calendars with DST and holidays: the Sunday demo is crypto, so ship `24x7` only.
3. Columnar store and LOD pyramid: keep history at ≤ 5k bars and stay on the reference store.
4. Embed examples beyond ESM and script tag (iframe and mobile become one page).
5. Light theme polish (tokens already exist).

**Protected (never cut):** merge correctness, series-key safety, visible gaps and honest feed state, the integrity overlay (flagship), the σ ruler, anchored timeframe switching, touch, `destroy()` cleanup, the public-API-only demo, data hygiene.

**First ship list:** 24×7 crypto, native 1m and 5m history, candles, linear price scale, anchored interaction, touch, recovery, teardown, D1, D2 ruler.

---

### WS1 · Series store (`packages/core/src/series/`)

- **Goal.** A production `ColumnarSeriesStore` implementing `SeriesStore`, plus an LOD pyramid.
- **Inputs.** `resolve.ts` (spec), `ReferenceSeriesStore` (oracle), `fixtures/conformance/series/`.
- **Deliver.** `Float64Array` columns plus `Uint8Array` flags. Incremental merge with the same results as `resolveBucket`. O(1) amortised tail tick. O(log n) for late ticks. `prependHistory` without O(n²). Incremental LOD tail update and lazy mid-history rebuild. Columnar read views for the scene builder (`times()`, `closes()` …, or a cursor).
- **Accept.** Registered in both `IMPLEMENTATIONS` arrays; all conformance, oracle and review tests pass; compared with the reference store on identical streams **with real retention limits**; volume equals the oracle exactly (re-sum the bucket in canonical order). Bench: 100k bars `setHistory` ≤ 50 ms; 1M tail ticks/s; LOD query ≤ 0.1 ms.
- **Out.** Rendering, calendars.

### WS2 · Calendars and scales (`packages/core/src/time/`, `packages/core/src/scale/`)

- **Goal.** `SlotCalendar` implementations (`24x7`, `24x5`, `us-equity` with DST and an injected holiday list), `TimeScale`, `PriceScale` (linear, log, percent), tick generators, label formatters through `TimeZoneResolver`.
- **Accept.** Property tests: `timeOf(slotOf(t)) === t` for in-session t; `xToSlot(slotToX(s)) ≈ s`; `yToPrice(priceToY(p)) ≈ p` in all modes. Time ticks fall on calendar boundaries in the display zone across DST transitions (fixture: 2026-03-08 and 2026-11-01 America/New_York). Price ticks are nice numbers with no label collisions for heights of 120–2000 px.
- **Out.** Viewport behaviour.

### WS3 · Viewport and interaction reducer (`packages/core/src/state/`)

- **Goal.** A pure `reduceViewport(state, intent, ctx)` covering every `Intent`: follow-live, anchored zoom, kinetic fling as a pure decay function, autoscale with hysteresis, resize stability, prepend compensation, anchored timeframe switch (D3).
- **Accept.** Property: `zoomAt(x, f)` then `zoomAt(x, 1/f)` restores the state. The slot under x is invariant under zoom. Resize keeps `rightSlot` and `barSpacing`. Prepending N bars keeps the visible time range identical. Following live advances exactly one slot per new bar.
- **Out.** DOM events (WS5 translates them).

### WS4 · Scene builder and headless chart (`packages/core/src/scene/`, `packages/core/src/headless.ts`)

- **Goal.** Layout (plot, price axis, time axis, volume pane), display lists per layer, the brand theme from `scene/theme.ts` (including `candleStyle: "hollow-up"` and ▲/▼ in the readout), and `createHeadlessChart` implementing `ChartApi` over an injected `Host`.
- **Accept.** Snapshot tests of `Scene` for canonical fixtures. Base build ≤ 4 ms at 2,000 visible bars (benchmark in Node). Axis width hysteresis test: 1,000 alternating ticks cause zero layout changes. Pixel-crisp rules (wicks on half-pixels at DPR 1 and 2) documented and unit-tested.
- **Out.** Canvas calls.

### WS5 · Canvas host (`packages/canvas/`)

- **Goal.** `createChart`: wrapper plus two canvases, a DPR-aware painter for every `Primitive`, input adapters (pointer events with capture, wheel modes, touch long-press and pinch, keyboard), a counting `Scheduler`, ResizeObserver, Intl `TimeZoneResolver`, cached `TextMeasurer` (awaits IBM Plex Mono before the first measure, re-measures once on `loadingdone`; see [brand](brand.md)), and `destroy()`.
- **Accept.** Playwright: renders in Chromium desktop and emulated iPhone/Pixel. Pinch and long-press work. 200× create/destroy leaves zero listeners, scheduler handles and canvases, and heap within 1 MB of baseline. No blank frame during continuous resize (pixel probe every frame). IIFE bundle ≤ 40 KB min+gzip together with core.
- **Out.** Chart math.

### WS6 · Feed client (`packages/core/src/feed/`, `packages/canvas/src/connectFeed.ts`)

- **Goal.** Implement `FeedTransition` (pure), a driver over the injected Scheduler, WebSocket transport, `connectFeed(chart, opts)`, resync via history REST, seq-gap detection, and a chaos transport wrapper (duplicate %, reorder window, drop %, partition, burst) for the demo and tests.
- **Accept.** Table-driven tests for every (state, event) pair. A simulated 2-minute partition converges, with the store equal to the relay's final bars. The chaos soak (10 min, 30% duplicates, 2 s reorder window, 5% drops plus backfill) converges.
- **Out.** Vendor specifics.

### WS7 · Relay (`apps/relay/`)

- **Goal.** A Node 22 service: Twelve Data upstream (WS plus REST), protocol v1 server, seq and epoch, replay ring, history endpoint with coverage and snapshot authority, credit guards, allowlist, per-IP limits, simulator adapter, `/healthz`, and static hosting of the demo build. Deploys to the existing `tape-b-bars-production` Railway service at cutover (ADR 0012).
- **Accept.** Contract tests against `parseServerMessage`. A recorded-fixture test of Twelve Data normalisation, with no network in CI. Key never appears in logs or responses (test greps output). `FEED=sim` works with no key.
- **Out.** Client code.

### WS8 · Differentiators (`packages/core/src/analytics/`, then scene layers)

- **Goal.** D1 integrity overlay (gap ranges from calendar vs store, revision markers, stale price line), D2 EWMA σ, ruler and cone (lognormal bands), D3 transient span band (with WS3).
- **Accept.** σ estimator matches a hand-computed fixture within 1e-12. z-score matches reference values; statuses for insufficient data, zero volatility and same slot. No probability is reported. Cone bands respect session calendars (no slots over weekends for equities). The overlay renders all three gap kinds distinctly (scene snapshot). "Insufficient data" below `minSamples`.
- **Can start now.** The math is independent of WS4.

### WS9 · Demo app (`apps/demo/`)

- **Goal.** The judged experience: a live chart (BTC/USD default), symbol and timeframe pickers, the integrity toggle, the ruler hint, the **chaos console**, the **leak meter** (create and destroy ×100 with live counters), the **convergence check** (client bars hash vs relay final bars hash), and four embed examples. Tape B Cloud identity throughout: site palette tokens, Inter for UI, the Baskerville stack for headlines, IBM Plex Mono for numbers, self-hosted fonts with their OFL licence, and both dark and light themes ([brand](brand.md)).
- **Accept.** Uses the public API only (lint: no imports from package internals). Lighthouse performance ≥ 90 on desktop. Works at 360 px wide. The demo script ([08-deploy-and-demo](08-deploy-and-demo.md)) runs end to end.

### WS10 · QA and benchmarks (`fixtures/`, `packages/*/test/`, `e2e/`, `bench/`)

- **Goal.** Grow the conformance fixtures (calendars, scales, viewport). Playwright e2e and leak tests. A benchmark runner with budgets as assertions. CI jobs for e2e (Chromium preinstalled; `--trace off`).
- **Accept.** CI red on any budget regression greater than 20%.

## Coordination rules

- **Contract changes** (anything exported from `packages/core/src/*.ts` interfaces, protocol or fixtures) need a separate small PR that updates the docs and the affected ADR first. Implementation PRs never change contracts silently.
- **Path ownership.** Edit only your workstream's paths. Cross-cutting fixes go through the owning stream, or a PR that names both.
- **Fixtures are shared truth.** Never edit an expected value to make a test pass. Fix the code, or open a contract PR explaining why the spec was wrong.
