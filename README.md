# Tape B Bars

A lean, portable, real-time financial charting engine, built from scratch for the Twelve Data hackathon, in the Tape B Cloud identity: blue rises, violet falls, numbers set in IBM Plex Mono.

- **Pure core.** Data reconciliation, calendars, scales, viewport state and layout in dependency-free TypeScript, compiled without DOM types. It runs in Node and is designed to port line for line to Dart and Flutter.
- **Thin hosts.** A Canvas2D host for the web (`createChart`), and a headless host for tests and workers.
- **Predictable live data.** Bars are a *set function* of their inputs, so duplicates and out-of-order updates cannot change the result. Gaps are explicit. Reconnects resync and converge.
- **Two things other charts do not do.** An integrity overlay that shows gaps, revisions and staleness, and a volatility-aware σ ruler with an expected-move cone.

> **Production:** this build supersedes the first Tape B Bars deployment at `tape-b-bars-production.up.railway.app`, which keeps serving until the cutover in [docs/08](docs/08-deploy-and-demo.md).

> **Status: foundation.** This PR fixes the contracts, the merge spec with its reference implementation and test vectors, the architecture and the plan. Rendering, the relay and the demo are the workstreams in [docs/06-workstreams.md](docs/06-workstreams.md).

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
| [08 · Deploy and demo](docs/08-deploy-and-demo.md) | Hosting and the 3-minute demo script |
| [09 · Acceptance criteria](docs/09-acceptance-criteria.md) | Every criterion mapped to the judging rubric, with status |
| [10 · Open questions](docs/10-open-questions.md) | Assumptions, dependencies, unresolved items, decision log |
| [Brand](docs/brand.md) | Tape B Cloud palette and typography, validated for contrast and colour vision |
| [ADRs](docs/adr/) · [Porting to Flutter](docs/porting-flutter.md) | Decisions with rejected alternatives |

## Layout

```
packages/core     pure engine: types, time, series, scale, state, scene, feed, analytics
packages/canvas   browser host: createChart, Canvas2D painter, input, scheduler
apps/relay        Node service: Twelve Data custody, protocol v1, history REST
apps/demo         judged demo: live chart, chaos console, leak meter, embeds
fixtures/         language-neutral conformance vectors
scripts/          CI guards (core purity)
```

## Develop

```bash
npm ci
```

```bash
npm run check
```

`check` runs, in order: the typecheck (core compiled without DOM types), the purity guard (no platform globals, no runtime dependencies in core), and the unit, conformance and property tests.

## Principles

1. Data in, events out. No internals leak through the API.
2. Correctness is specified as data (fixtures) and as properties, not as prose alone.
3. Speed, clarity and feel are measured against the budgets in the acceptance criteria.
4. Honest by default: simulated, stale, missing and revised data are always labelled.
