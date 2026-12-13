# 00 · The brief, read closely

This is our interpretation of the assignment. Every later decision traces back to a line here.

**Source.** [`mnvx/hackathon-frontend`](https://github.com/mnvx/hackathon-frontend) (commit `1554f56`, 13 Dec 2026). Its README matches the brief below word for word: no hidden requirements, so the design stands as written.

## What is being asked

> Build a lean, flexible charting library from scratch. No Chart.js, no TradingView Lightweight Charts, no uPlot. We want our own solution that drops into any web context today and ports cleanly to mobile (e.g. Flutter) later.

The deliverable is a **library**, not an app. The demo app exists to prove the library. Judges will wire the library into their own harness, so the public API and its failure behaviour count as much as the pixels.

## Requirements, decomposed

| # | Brief says | What it means in practice | Where we answer it |
|---|---|---|---|
| R1 | Load history, then apply live WebSocket events (~1/s/symbol) with no flicker, memory leaks or layout jumps | Render-on-demand with dirty layers. Bounded memory per symbol. Axis widths that do not jitter on every tick | ADR 0005, [02-architecture](02-architecture.md) §5 |
| R2 | Clean scaling, pan and zoom, crosshair and hover inspection, timeframe switching | Pure viewport reducer. Zoom anchored at the pointer. Timeframe switch keeps the user's place | ADR 0002, [04-api](04-api.md) |
| R3 | Predictable handling of reconnects and out-of-order or duplicate updates | Written merge rules with test vectors. A feed state machine. Gaps are explicit, never papered over | ADR 0003, [03-data-contracts](03-data-contracts.md) §4–5 |
| R4 | Chart state, data and time-scale math, and rendering in separate layers | Core package compiled **without DOM types**, enforced in CI. Renderer consumes a display list | ADR 0001, ADR 0006 |
| R5 | No heavy framework, no one-off script. No third-party charting libs | Zero runtime dependencies in core. esbuild, tsc and vitest only | ADR 0008 |
| R6 | Clear API: init, set series and history, push live updates, resize, destroy cleanly | `createChart` → `ChartApi`: one screen of methods. `destroy()` is provable through a counting scheduler | [04-api](04-api.md) |
| R7 | Think beyond the browser: explicit data structures, coordinate mapping and update rules | Plain-data contracts, language-neutral JSON conformance fixtures, a Dart porting map | [porting-flutter](porting-flutter.md) |
| R8 | Research first. Pick a focused set of high-value features, built reliably | Competitive study and selection rationale, including what we leave out | [01-research](01-research.md) |
| R9 | At least two capabilities missing or awkward in TradingView | Integrity overlay ("honest tape"), σ ruler plus expected-move cone | [01-research](01-research.md) §4, ADR 0009 |

## How the demo is judged, and what each criterion rewards

| Judging criterion | What a strong entry shows | Our proof |
|---|---|---|
| Live feed, scales, edge cases | The chart survives abuse *while you watch* | Chaos console: duplicate, reorder, drop, kill socket, partition, burst. Gaps heal on backfill |
| API, integration, cleanup | A harness wires in quickly; destroy leaves nothing behind | Three embed examples (ESM, script tag, iframe). Live leak meter: listeners, timers, frames and canvases return to zero |
| Architecture, portability | Core runs outside a browser | Headless chart in Node produces the same display list. Core purity is a CI gate |
| Product judgment, UX, wow | Deliberate choices, original features that make analysis smarter | Research doc plus two features built on engine data that other tools do not have |
| Decision-making | Can defend every choice, including failures | ADRs record the options considered and rejected. [10-open-questions](10-open-questions.md) keeps the log |
| Data hygiene | No raw series in globals or DOM. Render only the viewport. Honest about client-side limits | `#private` fields, no `data-*`, LOD per viewport, relay holds the key, written threat model |

## The owner's three pillars: speed, clarity, feel

These are the tie-breakers when two designs both meet the brief.

- **Speed.** Measured, not claimed. Budgets live in [09-acceptance-criteria](09-acceptance-criteria.md): tick-to-pixel under one frame, frame build under 4 ms for 2,000 visible bars, core plus canvas under 40 KB min+gzip.
- **Clarity.** One screen of API. Every number on screen can be inspected. Every state (live, stale, reconnecting, gap, revised) is labelled in plain words. The architecture is explainable in one diagram.
- **Feel.** Pan tracks the finger on the same frame. Fling has inertia. Zoom stays anchored under the cursor or pinch midpoint. Nothing jumps when a tick lands: axis widths have hysteresis, the last-price tag eases, and autoscale only expands mid-gesture.

## Submission rules (from `ai-transcripts-export.md`)

- **Every AI session used for the task**, raw and complete, zipped as `ai-transcripts/` with the tool name first in each file name (`claude-code-1.jsonl`). **Upload by 19:12.** The hackathon repo is stamped +04:00, so we read this as **15:12 UTC** (Q14).
- **Never commit transcripts** to the repo (`.gitignore` blocks `ai-transcripts/`).
- **Redact secrets** (Twelve Data key, "eval token", other keys) to `REDACTED`. Everything else stays, including mistakes and dead ends.
- Transcripts do not affect the score.

## What is not in the brief, and our assumptions

The assignment text does not include submission logistics. Assumptions, which [10-open-questions](10-open-questions.md) tracks:

- **Twelve Data is the live source.** This is the sponsor's hackathon and a key is already provisioned. The library itself stays feed-agnostic.
- **The demo must be live and hosted**, with a simulator fallback that is always labelled as simulated.
- **The repository must be public for judging.** It was created private: the owner decides when to flip it.
- **The deadline is today.** About six hours remained when the rules were read (09:16 UTC). The time-boxed schedule in [06-workstreams](06-workstreams.md) applies.
