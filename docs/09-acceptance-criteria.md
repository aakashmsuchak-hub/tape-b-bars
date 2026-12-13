# 09 · Acceptance criteria mapped to the judging rubric

Each criterion is testable. **Status** is updated by the PR that satisfies it. ✅ done · ◐ partial / simulated / deferred · ☐ open.

> **Live vs Simulated note:** No `TWELVE_DATA_API_KEY` is configured in this VM (`api.twelvedata.com` returns HTTP 401). All browser, relay, and chaos tests below ran against `FEED=sim` (tagged **Simulated**) plus recorded Twelve Data REST/WS fixtures (`fixtures/twelvedata/`). Live Twelve Data upstream verification on the deployed Railway service remains outstanding until owner cutover.

## Live feed, scales and edge cases

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-LIVE-01 | History then live ticks render with no blank frame and no flicker | `e2e/chart.spec.ts` pixel probe across 100 continuous resizes (0 blank frames) | WS5 | ✅ (`FEED=sim`) |
| AC-LIVE-02 | Duplicate ticks have no effect on bars | Fixture 01; property test; 601 s chaos soak (`ticksDuplicate=147`, 0 OHLCV mismatches) | WS1 | ✅ (`ReferenceSeriesStore`) |
| AC-LIVE-03 | Out-of-order ticks converge to the same bars | Fixtures 02–04; property test; 601 s chaos soak (734 reordered deliveries) | WS1 | ✅ (`ReferenceSeriesStore`) |
| AC-LIVE-04 | Final bars override tick-built bars and are marked revised | Fixture 05; `apps/demo/test/replay.test.ts`; `e2e/chart.spec.ts` hover `REVISED` check | WS1, WS8 | ✅ |
| AC-LIVE-05 | Missing intervals are visible as gaps and distinguish missing, pending, absent-in-source and no-trades | `headless.test.ts` scene snapshots + `e2e/chart.spec.ts` Replay gap→backfilling→repaired | WS2, WS8 | ✅ |
| AC-LIVE-06 | Reconnect resyncs and converges with relay final bars | `bench/chaos-soak.mjs` 601 s soak (40/40 bars, 0 missing, 0 OHLCV mismatches) + 180 s partition-overflow `ResyncMsg` exact hash match | WS6 | ✅ (`FEED=sim`; live TD key pending) |
| AC-LIVE-08 | A history response for a superseded series key never changes the visible series (switch 1m → 5m → 1m with slow responses) | `headless.test.ts`, `connectFeed.test.ts`, `e2e/chart.spec.ts` (`staleDropped > 0`) | WS4, WS6 | ✅ |
| AC-LIVE-09 | Initial load keeps live ticks that arrived before history; the forming bar becomes a snapshot, not a final | `headless.test.ts` contract test (`bucketEnd > asOf` + 5 s cutoff slack) | WS4 | ✅ |
| AC-LIVE-10 | REVISED survives compaction and replay; one horizon rule for ticks and history; exact volume under permutation; resets bump the revision | `pr1-review.test.ts`, fixtures 10–11, oracle property | WS1 | ✅ (`ReferenceSeriesStore`) |
| AC-LIVE-07 | Relay restart (new epoch) handled without stale resume | `feed.machine.test.ts`, `relay.test.ts` (`restartEpoch()`), `bench/chaos-soak.mjs` | WS6, WS7 | ✅ |
| AC-SCALE-01 | Zoom keeps the slot under the pointer fixed | `viewport.property.test.ts` | WS3 | ✅ |
| AC-SCALE-02 | Resize keeps the right edge and bar spacing, with no layout jump | `viewport.property.test.ts` + `e2e/chart.spec.ts` | WS3, WS5 | ✅ |
| AC-SCALE-03 | Timeframe switch keeps the anchor time within ±1 slot | `viewport.property.test.ts`, `headless.test.ts`, `e2e/chart.spec.ts` (1m→5m ≤ 300 s) | WS3 | ✅ |
| AC-SCALE-04 | Axis width does not change on 1,000 alternating ticks | `headless.test.ts` `AxisWidthHysteresis` (0 width changes across 1,000 ticks) | WS4 | ✅ |
| AC-SCALE-05 | Session compression and DST-correct labels | `calendar.test.ts` (2026-03-08 & 2026-11-01 `America/New_York` DST) | WS2 | ✅ |

## API, integration and cleanup

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-API-01 | A new harness can render data in ≤ 10 lines with the public API only | `scripts/check-demo-hygiene.mjs` checks `examples/esm.html` (6 JS lines) & forbids internal imports | WS9 | ✅ |
| AC-API-02 | Works from a script tag, ESM, an iframe and a mobile WebView | `e2e/chart.spec.ts` loads all 4 examples + verifies iframe wheel scrolls host page | WS9 | ✅ |
| AC-API-03 | Invalid input never throws; it is counted in `stats` | Fixture 08; `headless.test.ts`; `protocol.test.ts` | WS1, WS4 | ✅ |
| AC-API-04 | Every method is a safe no-op after `destroy()` | `headless.test.ts` + `connectFeed.test.ts` | WS4, WS5 | ✅ |
| AC-CLEAN-02 | Feed teardown is one-way: chart destroy closes the connection (socket, timers, in-flight fetches); connection close leaves the chart intact | `connectFeed.test.ts` + `e2e/leak.spec.ts` (`midFetchAborted=10/10`, `closePreservedChart=true`) | WS6 | ✅ |
| AC-CLEAN-01 | 200× create/destroy: zero listeners, scheduler handles and canvases; heap < +1 MB | `e2e/leak.spec.ts` CDP (`window=13→13`, `doc=0→0`, `container=0→0`, `pending=0`, `canvases=0`, `postDestroyRafs=0`, `heap=+811.6 KB`) | WS5 | ✅ |
| AC-TOUCH-01 | Pinch zoom, one-finger pan, long-press crosshair; vertical page scroll preserved | `e2e/chart.spec.ts` 360 px mobile + Touch emulation + CDP vertical swipe | WS5 | ✅ |

## Architecture and portability

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-ARCH-01 | Core compiles without DOM types and references no platform globals | `npm run typecheck`, `npm run check:purity` in CI | All | ✅ |
| AC-ARCH-02 | Core has zero runtime dependencies | Purity script (non-relative imports fail) | All | ✅ |
| AC-ARCH-03 | Headless chart produces the same scene as the browser for the same inputs | `headless.test.ts` scene snapshots + `painter.test.ts` | WS4, WS5 | ✅ |
| AC-ARCH-04 | Behaviour is specified by language-neutral fixtures | `fixtures/conformance/{series,calendars,scales,viewport,analytics}/` + `fixtures/twelvedata/` | WS10 | ✅ |
| AC-ARCH-05 | A Flutter port passes the same conformance fixtures as the TypeScript core | `flutter/tape_b_bars_core/test/conformance_test.dart` (32 Dart tests) | Flutter | ✅ |
| AC-ARCH-06 | Flutter paints a scene built by the TypeScript engine with correct colours and geometry | `flutter/tape_b_bars_flutter/test/painter_parity_test.dart` | Flutter | ✅ |

## Product judgment, UX and differentiators

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-UX-01 | Pan tracks input on the same frame; fling decays smoothly | `e2e/chart.spec.ts` input→rAF probe (< 80 ms double-rAF), `viewport.property.test.ts` | WS3, WS5 | ✅ |
| AC-UX-02 | Transport health and per-symbol quote freshness are shown separately: a healthy socket with a stalled symbol reads "live · quote stale"; simulation and market closure are their own labels | `headless.test.ts`, `feed.machine.test.ts`, `relay.test.ts` | WS6, WS8 | ✅ |
| AC-LENS-01 | Agent Lens draws evidence-backed marks and accepts a single paired review | studies.test.ts and e2e/lens.spec.ts | WS4, WS7, WS8, WS9 | ✅ |
| AC-STUDY-01 | MA warm-up, MACD, RSI, volume and CMF respect missing observations | studies.test.ts and e2e/lens.spec.ts | WS4, WS8, WS9 | ✅ |
| AC-D1-01 | Optional data corrections overlay shows the four gap kinds, revisions (live vs final OHLC on hover) and staleness; recovery is verifiable through `chart.digest` | `headless.test.ts`, `replay.test.ts`, `e2e/chart.spec.ts` (`repaired ✓` + hover diff) | WS8 | ✅ |
| AC-D2-01 | σ ruler reports change, bars, gap slots, σ and z, close to close, with σ from completed bars through the start; no probability | `analytics.test.ts` (≤ 1e-12 vs hand fixture), `e2e/chart.spec.ts` | WS8 | ✅ |
| AC-D2-02 | Statuses instead of numbers for insufficient data, zero volatility and same slot. Cone (conditional) is pinned, respects sessions and marks the first breach | `analytics.test.ts` + `e2e/chart.spec.ts` (`insufficient-data`). Expected-move cone deliberately deferred per cut list | WS8 | ◐ cone deferred |
| AC-D2-03 | Expected-move cone: same σ as the ruler (a ruler end lies inside the kσ band of a cone from its start exactly when |z| ≤ k); driftless lognormal bands over session slots; honest status captions; pinned origins mark the first close outside 2σ; distinct 1σ/2σ by fill, edge style and label; edges 3:1, labels 4.5:1; full horizon visible at the live edge; compact on phones | `cone.test.ts`; screenshots in the PR (dark, light, ruler, phone) | WS8 | ✅ |
| AC-D3-01 | Anchored timeframe switch keeps the anchor time within ±1 slot (protected). The span-highlight animation is dropped | `e2e/chart.spec.ts` (1m→5m ≤ 300 s); span-highlight animation cut per `docs/06` | WS3 | ✅ |

## Decision-making

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-DEC-01 | Every major decision has an ADR with the rejected alternatives | `docs/adr/0001`–`0013` | All | ✅ |
| AC-DEC-02 | Failures and reversals are logged | Decision log in [10-open-questions](10-open-questions.md) | All | ✅ |

## Data hygiene

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-HYG-01 | No series data in globals, the DOM or console | `e2e/chart.spec.ts` scans `window` keys, `data-*` attributes, DOM, and console | WS5, WS10 | ✅ |
| AC-HYG-02 | Scene work is bounded by viewport width, not history length | `bench/run.mjs` (61 primitives / 81 visible candles identical at 1k vs 5k bars); `headless.test.ts` | WS4, WS10 | ✅ |
| AC-HYG-03 | Vendor key never leaves the relay | `apps/relay/test/relay.test.ts` greps `/healthz`, errors, WS frames, and logs | WS7 | ✅ |
| AC-HYG-04 | Threat model documented, including what cannot be protected | [03-data-contracts](03-data-contracts.md) §7 | Foundation | ✅ |

## Brand (Tape B Bars in the Tape B Cloud identity)

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-BRAND-01 | Chart colours come only from `scene/theme.ts`; both themes meet 3:1 for marks and 4.5:1 for text | `theme.test.ts` in CI; `scripts/check-demo-hygiene.mjs` forbids raw hex in demo TS | WS4, WS9 | ✅ |
| AC-BRAND-02 | Up and down stay distinguishable under colour-vision deficiency, and direction is never colour-alone | Validator table in [brand](brand.md); `▲`/`▼` in crosshair readout; `hollow-up` style | WS4 | ✅ |
| AC-BRAND-03 | System typography keeps the price gutter stable | `e2e/chart.spec.ts` (450 ms throttled TTF, 0 px axis-line shift) | WS5 | ✅ |
| AC-BRAND-04 | Obsidian and Paper use the specified directional, plot and surface colours across the chart and interface | e2e/palette.spec.ts and theme.test.ts | WS4, WS9, WS10 | ✅ |

## Performance budgets (speed)

| ID | Budget | Measured by | Result |
|---|---|---|---|
| AC-PERF-01 | Tick → paint ≤ 1 frame | `e2e/chart.spec.ts` input→double-rAF probe | < 80 ms double-rAF (`mean` headless build 3.19 ms) ✅ |
| AC-PERF-02 | Base layer build ≤ 4 ms @ 2,000 visible bars; overlay ≤ 1 ms | `bench/run.mjs` | Base **3.186 ms** mean, Overlay **0.519 ms** mean ✅ |
| AC-PERF-03 | Store load of 100k bars ≤ 50 ms (production store; reference store exempt, capped at 5k bars) | Exempt per cut list (`ReferenceSeriesStore` shipped at 5k cap) | Deferred (exempt) ◐ |
| AC-PERF-04 | Bundle core + canvas ≤ 40 KB min+gzip | `scripts/build.mjs` & `bench/run.mjs` | **32.38 KB** IIFE gzip / **32.13 KB** ESM gzip ✅ |
| AC-PERF-05 | Heap per symbol-timeframe at 100k bars ≤ 6 MB | Deferred with `ColumnarSeriesStore` | Deferred ◐ |
