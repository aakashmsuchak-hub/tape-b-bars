# Tape B Bars

Tape B Bars marks price levels on a live chart and shows the candles behind each decision. The default Tape B Obsidian chart uses blue for rises and violet for falls.

1. Open **Agent Lens**. The local rule-based agent groups confirmed swing points, marks repeated tests and connects rising lows or falling highs. Select a technical level to add the high, low or midpoint of the last 20 completed candles.
2. To use an external agent, choose **Pair an agent**. Connect a trusted Streamable HTTP MCP client to the same host at `/mcp` and give it the private instruction. It can read a derived snapshot and choose marks with a reason. Pairing lasts five minutes and permits one decision. Keep the code private. The relay holds sessions in memory on one replica.
3. Choose **Measure** and drag across a move to compare its size with volatility estimated before the move. Choose **Studies** for moving averages and indicators. Volume and Chaikin money flow require reported volume.
4. Switch to seconds to see only recent retained ticks. A second without an observation has no candle. The relay never subdivides minute bars.
5. Open **Developer tools** to test recovery, verify cleanup or try the embeds.

- **Pure core.** Data reconciliation, calendars, scales, viewport state and layout in dependency-free TypeScript, compiled without DOM types. It runs in Node and is designed to port line for line to Dart and Flutter.
- **Thin hosts.** A Canvas2D host for the web (`createChart`), and a headless host for tests and workers.
- **Predictable live data.** Bars are a *set function* of their inputs, so duplicates and out-of-order updates cannot change the result. Gaps are explicit. Reconnects resync and converge.

> **Status: implemented.** Pure-TS core (`createHeadlessChart`, calendars, scales, viewport reducer, integrity gaps, σ ruler, feed driver), Canvas2D browser host (`createChart`, `connectFeed`), Node 22 Twelve Data/simulator relay, Tape B Cloud demo app, embeds, benchmarks, and Playwright/CDP e2e tests are implemented and verified.

> **Production:** live at `tape-b-bars-production.up.railway.app`. Every merge to `main` deploys automatically. The proposed custom domain is `bars.tapeb.cloud`; see [docs/08](docs/08-deploy-and-demo.md).

## Read in this order

| Doc | What it settles |
|---|---|
| [00 · Brief](docs/00-brief.md) | Our reading of the assignment and rubric |
| [01 · Research](docs/01-research.md) | What we copied, what we fixed, what we built, what we left out |
| [02 · Architecture](docs/02-architecture.md) | Layers, frame pipeline, memory, lifecycle |
| [03 · Data contracts](docs/03-data-contracts.md) | Units, wire protocol, merge rules, gaps, reconnects, data hygiene |
| [04 · API](docs/04-api.md) | `createChart` → `ChartApi`, embedding, input mapping |
| [05 · Twelve Data](docs/05-twelve-data.md) | Relay, normalisation, credits |
| [06 · Workstreams](docs/06-workstreams.md) | Ten parallel streams with owned paths and acceptance tests |
| [07 · Testing](docs/07-testing.md) | Oracle, fixtures, property tests, leak and chaos tests |
| [08 · Deploy and demo](docs/08-deploy-and-demo.md) | Live hosting (auto-deploy on merge), the tapeb.cloud domain steps, and the 2-minute demo script |
| [09 · Acceptance criteria](docs/09-acceptance-criteria.md) | Every criterion mapped to the judging rubric, with status |
| [10 · Open questions](docs/10-open-questions.md) | Assumptions, dependencies, unresolved items, decision log |
| [Brand](docs/brand.md) | Tape B Cloud palette and typography, validated for contrast and colour vision |
| [ADRs](docs/adr/) · [Flutter port](docs/porting-flutter.md) (shipped in `flutter/`, verified by the shared fixtures) | Decisions with rejected alternatives |

## Layout

```
packages/core     pure engine: types, time, series, scale, state, scene, feed, analytics
packages/canvas   browser host: createChart, Canvas2D painter, input, scheduler, connectFeed
apps/relay        Node service: Twelve Data custody, protocol v1, history REST, static demo
apps/demo         judged demo: live chart, Replay scenario, chaos console, leak meter, embeds
fixtures/         language-neutral conformance vectors & Twelve Data fixtures
e2e/ & bench/     Playwright Chromium + CDP leak tests, benchmarks, chaos soak
scripts/          CI guards (core purity, demo public-API hygiene, esbuild bundler)
```

## Develop & Run

```bash
npm ci
npm start           # builds library/demo/relay and launches the relay + demo at http://127.0.0.1:8080 (FEED=sim unless TWELVE_DATA_API_KEY is set)
```

Verify everything:

```bash
npm run check       # typecheck (core without DOM, canvas, relay, demo) + core purity + vitest
npm run check:demo  # public-API-only and brand-token lint on apps/demo
npm run build       # ESM + IIFE + .d.ts + demo + relay + <= 40 KB min+gzip bundle check
npm run bench       # base/overlay scene build timings and viewport-bounded work assertions
npm run test:e2e    # Playwright Chromium e2e + 200-cycle CDP leak verification
```

`check` runs, in order: the typecheck (core compiled without DOM types), the purity guard (no platform globals, no runtime dependencies in core), and the unit, conformance and property tests.

## Principles

1. Data in, events out. No internals leak through the API.
2. Correctness is specified as data (fixtures) and as properties, not as prose alone.
3. Speed, clarity and feel are measured against the budgets in the acceptance criteria.
4. Honest by default: simulated, stale, missing and revised data are always labelled.
