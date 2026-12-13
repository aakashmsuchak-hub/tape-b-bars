# ADR 0009 · Feature selection: reliable core, two original capabilities

**Status:** Accepted · 2026-12-13

## Decision
Build the core interaction set in [01-research](../01-research.md) §3, plus **D1 integrity overlay** and **D2 σ ruler with expected-move cone**. D3 (anchored timeframe switch with span highlight) is a stretch goal.

## Why these
Each differentiator (a) solves a real pain point, (b) is missing or awkward in TradingView, (c) is computed from data our engine already has (provenance flags, slot calendar, close column), and (d) demos in under 20 seconds.

## Rejected
Drawing tools, an indicator catalogue, multi-pane layouts, compare overlays, WebGL, volume profile, intrabar tick-path lens, agent-readable briefs: reasons in [01-research](../01-research.md) §3–4. The common thread: breadth we could not make rock-solid in the time available, or features whose data Twelve Data cannot honestly supply for the demo.
