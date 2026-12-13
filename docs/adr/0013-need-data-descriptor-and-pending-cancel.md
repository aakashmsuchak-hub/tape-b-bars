# ADR 0013 · Expose series descriptor on `needData` and return a cancel handle from `markPending`

**Status:** Accepted · 2026-12-13

## Context
Two gaps appeared when wiring the feed adapter (`connectFeed`, WS6) strictly over the public `ChartApi` surface:

1. `NeedDataEvent` previously supplied `{ key, reason, from, to }` where `key` is an opaque `SeriesKey`. Without `symbol` and `timeframe`, an adapter built exclusively on the public API could not determine what to request from `/v1/history` or subscribe to on `/v1/stream` without either parsing the opaque key or inspecting private state—both of which violate the design rules in `docs/04-api.md`.
2. `markPending(key, from, to)` returned `void`, leaving no clean way for a feed adapter to clear a pending `"backfilling"` indicator if a history fetch failed (`HTTP 500`, rate limit, network failure) or was aborted (timeframe switch). Calling `mergeHistory` with a fabricated empty page would falsely inject a `coverage` interval and turn `"missing"` into `"absent-in-source"`.

## Decision
1. Add `readonly series: SeriesDescriptor` to `NeedDataEvent` (`packages/core/src/api.ts`).
2. Change `ChartApi.markPending(key, from, to)` to return `Unsubscribe` (`() => void`), an idempotent cancel handle that clears only that pending registration (while `mergeHistory` also clears pending ranges overlapped by `page.coverage`, and series changes/`destroy()` clear all pending ranges).
3. Add `readonly hollowUp?: boolean` on the `candles` display-list primitive (`packages/core/src/scene/displayList.ts`) so `ChartOptions.candleStyle: "hollow-up"` renders in a single batched primitive.

## Alternatives considered
| Option | Why rejected |
|---|---|
| Parse `SeriesKey` strings in `connectFeed` | Couples adapter to internal key encoding; breaks opacity guarantee of `SeriesKey` |
| Add `chart.series(): SeriesDescriptor \| null` getter | Race condition if the user switches series before an async `needData` handler reads the descriptor; attaching `series` to the event guarantees the event carries its exact descriptor |
| Pass `symbol` and `timeframe` via `ConnectFeedOptions` | Breaks single source of truth (`chart.setSeries` / `chart.setTimeframe` would diverge from the feed adapter) |
| Call `mergeHistory` with empty bars on fetch error | Falsely records source `coverage` over an un-fetched range, hiding genuine `"missing"` gaps |

## Consequences
- `SeriesKey` remains strictly opaque across the public API and demo.
- `connectFeed` registers its `needData` and `destroy` listeners before the caller invokes `setSeries`, receives `ev.series` with every `needData`, and reliably clears pending indicators in `finally` on both success and failure/abort.
- Existing `ChartApi` consumers that ignore the return value of `markPending` remain source-compatible.
