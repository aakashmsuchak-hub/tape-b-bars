# ADR 0001 · Pure core, display list as the renderer contract

**Status:** Accepted · 2026-12-13

## Context
The brief demands that state, data and scale math, and rendering live in separate layers, so the core makes sense outside a browser, and that porting to Flutter does not mean untangling spaghetti. The prior Tape B Bars engine (`chartEngine.ts`, 2,877 lines) mixed DOM events, scale math, layout and Canvas calls in one class: fast, but not portable.

## Decision
- `@tape-b-bars/core` owns all chart logic, **including layout**. It outputs a `Scene`: a per-layer list of primitives in CSS px (`scene/displayList.ts`).
- `@tape-b-bars/canvas` translates DOM input into `Intent`s and paints `Scene`s. It contains no chart math.
- Core is compiled without DOM types, and a CI script rejects platform globals and non-relative imports.

## Alternatives considered
| Option | Why rejected |
|---|---|
| Core exposes scales; each renderer does its own layout | Layout (axis widths, label collision, candle geometry) is half the chart's logic. Duplicating it per platform guarantees drift between web and Flutter |
| A renderer interface with methods (`drawCandle(...)`) called by core | Couples core to call order and an immediate-mode API. Harder to snapshot-test. A display list is just data: diffable, testable, serialisable |
| SVG or DOM rendering | Does not scale to thousands of marks at 60 fps; Flutter has no DOM |

## Consequences
- A per-frame allocation cost. Mitigated by building only invalidated layers and by LOD. The encoding is open (Q4) behind the types.
- Headless snapshot tests of complete layouts in Node become possible: a strong portability proof for judges.
