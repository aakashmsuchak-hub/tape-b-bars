# 07 · Testing strategy

Testing follows the layers. Most of the correctness lives in core, so most tests run in Node in milliseconds with no browser.

| Level | Tool | Where | Proves |
|---|---|---|---|
| Unit | vitest | `packages/*/test` | Each function's contract |
| **Conformance** | vitest + JSON vectors | `fixtures/conformance/**` | Behaviour is specified in data, so the TS reference, the TS production code and the Dart port all agree |
| **Property** | fast-check | `*.property.test.ts` | Order-independence, idempotence, invertible scales, zoom anchoring, OHLC invariants |
| Scene snapshot | vitest | `packages/core/test/scene*.test.ts` | Pixel layout without pixels: the display list is the rendering contract |
| Browser e2e | Playwright (preinstalled Chromium) | `e2e/` | Real input, real canvases, touch emulation, embeds |
| Leak | Playwright + CDP | `e2e/leak.spec.ts` | `destroy()` releases everything |
| Soak and chaos | Node + Playwright | `e2e/soak.spec.ts` | Convergence under adversarial delivery over minutes |
| Benchmark | Node script with budgets as assertions | `bench/` | Speed claims are numbers, not adjectives |

## 1. The oracle pattern (already in place)

The spec function `resolveBucket` is the oracle. Property tests group a random input set by bucket and resolve it directly, with no store code involved, then require every store's output to equal it under any permutation, duplication and batching. `ReferenceSeriesStore` (simple, and the store M1 ships on) and any production store are registered in `IMPLEMENTATIONS`. A production store must also be compared with the reference store **on identical streams with real retention limits**, since the horizon rule is the one deliberately order-dependent rule. A Dart port runs the same JSON fixtures.

The suite has been mutation-checked: making the close depend on arrival order fails three fixtures and the convergence property.

## 2. Determinism

Core receives `Clock`, `Scheduler` and a `random` function by injection. Tests use a manual clock and a manual scheduler (`advance(ms)`, `flushFrames()`), so reconnect backoff, staleness and fling animations are tested exactly, with no sleeps.

## 3. Browser e2e (WS5, WS10)

- Desktop Chromium and emulated devices (iPhone 15, Pixel 8). Do not set `deviceScaleFactor` on named devices.
- Scenarios: load history; push ticks; pan, zoom, pinch, long-press crosshair; timeframe switch keeps the anchor time within ±1 slot; resize storm (100 resizes in 2 s) with a pixel probe proving no blank frame; wheel-mode `modifier` lets the page scroll.
- Screenshots for humans at `deviceScaleFactor: 2`; probes at 1.
- Always `--trace off` unless debugging a failure.

## 4. Leak test (judging criterion: "Does destroy() clean up every listener, loop and timer?")

```
baseline = { listeners: CDP DOMDebugger.getEventListeners(window, document, container),
             scheduler: TapeBBars.__testing.pendingHandles(),   // test build only
             canvases: document.querySelectorAll("canvas").length,
             heap: CDP HeapProfiler.collectGarbage + Runtime.getHeapUsage }
repeat 200: chart = createChart(el); key = setSeries(..); replaceHistory(key, 5k bars); push 100 ticks;
            connectFeed(chart, ..) with a fetch in flight; hover; pinch; resize; destroy()
assert the socket is closed and in-flight fetches were aborted (feed owns them; chart destroy triggers close)
assert listeners, scheduler, canvases == baseline; heap - baseline < 1 MB
assert no rAF fires in the 500 ms after the last destroy (patched rAF counter)
```

The demo's leak meter runs the same loop live, on screen.

## 5. Chaos and convergence

The chaos transport (WS6) sits between the socket and the chart:

| Fault | Parameters |
|---|---|
| Duplicate | p ∈ [0, 0.5] per message |
| Reorder | Hold each message for U(0, window) ms, window up to 5 s |
| Drop | p, with seq gaps detected → resync |
| Partition | Close the socket for N s; the server keeps producing |
| Burst | Replay at up to 200 msg/s |
| Relay restart | New epoch; client must discard resume state |

**Convergence check, through the public API.** After the faults stop and resync completes, compare `chart.digest(key, from, to)` with the relay's digest of the same closed range. Both report expected slots, bars, missing slots, revised and conflict counts, and a hash over (t, o, h, l, c, v, **flags**). Three outcomes are distinguished on screen:
- **unchanged**: nothing needed repair;
- **repaired ✓**: gaps or revisions were fixed and the digests now match;
- **diverged ✗**: with the mismatching counts.

Hashing flags and counting missing slots means a range that "converged" by losing a bar or a revision marker cannot pass.

**Deterministic gap scenario (the demo's centrepiece).** Random chaos can recover without ever showing a missing candle: a 20 s outage on 1m bars is covered by the 180 s replay ring. The labelled **scripted replay** instead withholds one whole minute of ticks, delays its backfill by 8 s, and injects a final bar that disagrees with the live-built one. Every run shows the same sequence: the gap appears, turns pending, is repaired, and the revised bar shows live vs final on hover. It runs on a recorded series, clearly labelled *Replay*. Genuinely live data stays on a separate tab.

## 6. What we do not test, and why

- **Pixel-perfect screenshot diffs across browsers.** Fonts and antialiasing vary. Scene snapshots cover layout; e2e covers presence and behaviour.
- **Real Twelve Data in CI.** No secrets in CI. Normalisation is tested against recorded fixtures; live behaviour is checked manually in the pre-demo checklist.
