# 09 · Acceptance criteria mapped to the judging rubric

Each criterion is testable. **Status** is updated by the PR that satisfies it. ✅ done · ◐ partial · ☐ open.

## Live feed, scales and edge cases

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-LIVE-01 | History then live ticks render with no blank frame and no flicker | e2e pixel probe on every frame during 60 s of 1 Hz ticks | WS5 | ☐ |
| AC-LIVE-02 | Duplicate ticks have no effect on bars | Fixture 01; property test (idempotence) | WS1 | ◐ oracle ✅ |
| AC-LIVE-03 | Out-of-order ticks converge to the same bars | Fixtures 02–04; property test (any permutation) | WS1 | ◐ oracle ✅ |
| AC-LIVE-04 | Final bars override tick-built bars and are marked revised | Fixture 05 | WS1, WS8 | ◐ oracle ✅ |
| AC-LIVE-05 | Missing intervals are visible as gaps and distinguish missing, pending and confirmed-empty | Scene snapshot; e2e partition test | WS2, WS8 | ☐ |
| AC-LIVE-06 | Reconnect resyncs and converges with relay final bars | Chaos soak convergence hash | WS6 | ☐ |
| AC-LIVE-07 | Relay restart (new epoch) handled without stale resume | Feed machine table test | WS6, WS7 | ☐ |
| AC-SCALE-01 | Zoom keeps the slot under the pointer fixed | Property test | WS3 | ☐ |
| AC-SCALE-02 | Resize keeps the right edge and bar spacing, with no layout jump | Reducer test plus e2e | WS3, WS5 | ☐ |
| AC-SCALE-03 | Timeframe switch keeps the anchor time within ±1 slot | e2e | WS3 | ☐ |
| AC-SCALE-04 | Axis width does not change on 1,000 alternating ticks | Scene test | WS4 | ☐ |
| AC-SCALE-05 | Session compression and DST-correct labels | Calendar fixtures | WS2 | ☐ |

## API, integration and cleanup

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-API-01 | A new harness can render data in ≤ 10 lines with the public API only | `examples/esm.html` line count; demo lint forbids internal imports | WS9 | ☐ |
| AC-API-02 | Works from a script tag, ESM, an iframe and a mobile WebView | Four example pages, each e2e-loaded | WS9 | ☐ |
| AC-API-03 | Invalid input never throws; it is counted in `stats` | Fixture 08; fuzz test of `pushTicks` and `pushBars` | WS1, WS4 | ◐ |
| AC-API-04 | Every method is a safe no-op after `destroy()` | Unit test over all methods | WS4, WS5 | ☐ |
| AC-CLEAN-01 | 200× create/destroy: zero listeners, scheduler handles and canvases; heap < +1 MB | Leak e2e | WS5 | ☐ |
| AC-TOUCH-01 | Pinch zoom, one-finger pan, long-press crosshair; vertical page scroll preserved | Device-emulated e2e | WS5 | ☐ |

## Architecture and portability

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-ARCH-01 | Core compiles without DOM types and references no platform globals | `npm run typecheck`, `npm run check:purity` in CI | All | ✅ |
| AC-ARCH-02 | Core has zero runtime dependencies | Purity script (non-relative imports fail) | All | ✅ |
| AC-ARCH-03 | Headless chart produces the same scene as the browser for the same inputs | Scene snapshot shared by the Node test and e2e | WS4, WS5 | ☐ |
| AC-ARCH-04 | Behaviour is specified by language-neutral fixtures | `fixtures/conformance/**` covers series (✅), calendars, scales, viewport | WS10 | ◐ |

## Product judgment, UX and differentiators

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-UX-01 | Pan tracks input on the same frame; fling decays smoothly | Manual plus frame timing in e2e (input → paint ≤ 16 ms) | WS3, WS5 | ☐ |
| AC-UX-02 | Stale feed is visibly stale within staleMs | Feed machine plus scene test | WS6, WS8 | ☐ |
| AC-D1-01 | Integrity overlay shows gaps, revisions and staleness, with crosshair detail | Scene snapshots; demo beat | WS8 | ☐ |
| AC-D2-01 | σ ruler reports change, bars, σ, z and p, with σ as of the start point | Analytics fixtures; demo beat | WS8 | ☐ |
| AC-D2-02 | Cone respects sessions and shows "insufficient data" below 30 returns | Analytics tests | WS8 | ☐ |
| AC-D3-01 | Anchored timeframe switch with span highlight (stretch) | e2e | WS3, WS8 | ☐ |

## Decision-making

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-DEC-01 | Every major decision has an ADR with the rejected alternatives | `docs/adr/` | All | ◐ |
| AC-DEC-02 | Failures and reversals are logged | ADR "Superseded" entries; decision log in open questions | All | ◐ |

## Data hygiene

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-HYG-01 | No series data in globals, the DOM or console | e2e scans `window` keys, DOM attributes and console output for prices | WS5, WS10 | ☐ |
| AC-HYG-02 | Scene work is bounded by viewport width, not history length | Bench: build time flat from 10k to 1M bars | WS4 | ☐ |
| AC-HYG-03 | Vendor key never leaves the relay | Relay test greps all responses and logs | WS7 | ☐ |
| AC-HYG-04 | Threat model documented, including what cannot be protected | [03-data-contracts](03-data-contracts.md) §7 | Foundation | ✅ |

## Brand (Tape B Bars in the Tape B Cloud identity)

| ID | Criterion | How verified | Owner | Status |
|---|---|---|---|---|
| AC-BRAND-01 | Chart colours come only from `scene/theme.ts`; both themes meet 3:1 for marks and 4.5:1 for text | `theme.test.ts` in CI; demo lint forbids raw hex outside theme and CSS token files | WS4, WS9 | ◐ tokens ✅ |
| AC-BRAND-02 | Up and down stay distinguishable under colour-vision deficiency, and direction is never colour-alone | Validator table in [brand](brand.md); ▲/▼ in the readout; `hollow-up` style | WS4 | ◐ tokens ✅ |
| AC-BRAND-03 | IBM Plex Mono loaded before the first measure: no axis-width jump when the font arrives | e2e: throttle the font request, assert the axis width is unchanged after load | WS5 | ☐ |
| AC-BRAND-04 | Name, palette and type match the Tape B Cloud site in dark and light | Side-by-side screenshot review against tapeb-site | WS9 | ☐ |

## Performance budgets (speed)

| ID | Budget | Measured by |
|---|---|---|
| AC-PERF-01 | Tick → paint ≤ 1 frame | e2e timing |
| AC-PERF-02 | Base layer build ≤ 4 ms @ 2,000 visible bars; overlay ≤ 1 ms | `bench/scene` |
| AC-PERF-03 | `setHistory(100k)` ≤ 50 ms | `bench/store` |
| AC-PERF-04 | Bundle core + canvas ≤ 40 KB min+gzip | Build size check in CI |
| AC-PERF-05 | Heap per symbol-timeframe at 100k bars ≤ 6 MB | `bench/memory` |
