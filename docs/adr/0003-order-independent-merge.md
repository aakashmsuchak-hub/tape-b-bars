# ADR 0003 · Bars are a set function of their inputs

**Status:** Accepted · 2026-12-13 (amended the same day, see below)

## Context
The brief requires predictable handling of reconnects and out-of-order or duplicate updates. Lightweight Charts' `update()` only edits the last bar, so out-of-order data is the integrator's problem. The prior Tape B Bars engine applied late ticks by overwriting `close` with whichever late tick arrived, which is order-dependent and wrong.

## Decision
A bucket's bar is a pure function of the *set* of final bars, snapshots and deduplicated ticks it received (`series/resolve.ts`). Open and close come from a total order (ts, seq, p). High and low are max and min. Volume is additive over deduplicated ticks after the snapshot's `asOf`. Final bars win. Provenance flags are also set functions. A naive `ReferenceSeriesStore` is the executable spec; production stores must match it under property tests.

## Alternatives considered
| Option | Why rejected |
|---|---|
| Last-write-wins per bucket | Order-dependent; a late tick corrupts the close |
| Reject anything not newer than the last bar (LWC style) | Loses real data; forces full reloads |
| Buffer and sort with a fixed delay before applying | Adds latency to every tick to fix a rare case; still wrong past the window |

## Amendment
The first draft ignored ticks for buckets that already had a final bar. Property testing showed that this made `REVISED` depend on arrival order (a tick before the final counted; after, it did not). Ticks for final buckets are now recorded for provenance but cannot change OHLC.

## Amendment 2 (independent review, same day)
The review reproduced four defects in the reference store and two weaknesses in the rules. All were accepted and fixed:
- **Compaction erased REVISED on replay.** It froze the resolved final instead of the provisional state. It now folds the provisional state.
- **The horizon applied only after tick ingestion.** One horizon rule now covers every path, and late ticks are reported for repair.
- **Volume depended on summation order.** It is now summed in canonical tick order.
- **An empty `setHistory` did not signal a reset.** It now bumps the revision and sets `reset`.
- **Conflicting finals:** "highest close wins" rejected downward corrections. The highest source revision now wins, and the bar is flagged CONFLICT.
- **Snapshot authority:** response time cannot prove what a vendor included. The close compares against `cutoff` (stated, or asOf − 5 s).

The property tests now compare against an independent oracle (the spec applied to grouped inputs) with non-integer volumes, not against the store's own baseline.

## Consequences
- Duplicate and reorder chaos in the demo is harmless *by construction*, not by luck.
- Bounded memory requires a retention horizon. Ticks older than it are dropped and repaired by backfill: the one documented order-dependent rule.
