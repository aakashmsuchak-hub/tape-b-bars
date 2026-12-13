# 03 · Data contracts

The source of truth is the TypeScript in `packages/core/src`. This document explains it and records the rules that types cannot express.

## 1. Units, fixed for the whole codebase

| Quantity | Unit | Why |
|---|---|---|
| Bar time `t` | Integer Unix **seconds**, UTC, bucket open | Matches Twelve Data and most vendors. Fits in an int in Dart |
| Event time `ts`, `asOf` | Integer Unix **milliseconds**, UTC | Sub-second ordering where sources provide it |
| Daily and longer bars | Session date at 00:00 UTC | Timezone-free keys (see `time/timeframe.ts` header) |
| Price, volume | IEEE-754 double | Volume `NaN` in memory, `null` on the wire, means "this feed has no volume" |
| Pixels | CSS px in core | The host applies devicePixelRatio |

## 2. Core types (summary)

`Bar`, `Tick`, `BarUpdate` (final | snapshot + asOf), `BarCell` (bar + provenance flags), `IngestStats`, `GapRange`, `FeedState`, `SeriesDescriptor`. See `packages/core/src/types.ts`.

## 3. Wire protocol v1 (relay ↔ client)

JSON text frames over one WebSocket per client. Types are in `packages/core/src/feed/protocol.ts`; `parseServerMessage` validates every frame and never throws.

```jsonc
// server → client
{"type":"hello","v":1,"epoch":"r-7f3a","serverTime":1797148801234,"heartbeatMs":10000,"simulated":false}
{"type":"tick","sym":"BTC/USD","ts":1797148801000,"p":48412.7,"seq":1042}
{"type":"bar","sym":"BTC/USD","tf":"1m","t":1797148740,"o":48420.1,"h":48431,"l":48401.2,"c":48412.7,"v":null,"authority":"final","asOf":1797148801234}
{"type":"status","sym":"AAPL","state":"market_closed"}
{"type":"hb","serverTime":1797148811234}
{"type":"resync","sym":"BTC/USD","fromTime":1797148500}
{"type":"error","code":"rate_limited","message":"too many subscriptions"}

// client → server
{"type":"subscribe","syms":["BTC/USD"],"resume":{"epoch":"r-7f3a","lastSeq":{"BTC/USD":1042}}}
{"type":"unsubscribe","syms":["BTC/USD"]}
```

```
GET /v1/history?sym=BTC%2FUSD&tf=1m&from=1797118860&to=1797148800&limit=500
→ {"sym":"BTC/USD","tf":"1m","asOf":1797148801234,"absentMeans":"unknown",
   "coverage":{"from":1797118860,"to":1797148800},
   "bars":[[1797118860,48100.2,48120,48090.5,48110,null], ...],
   "exhausted":false}
```

Rules:

- **`seq`** is per symbol, per relay epoch, and strictly increases by 1. A jump means the client missed events: it resyncs without dropping the socket.
- **`epoch`** changes when the relay restarts. Resume state from another epoch is discarded.
- **Resume.** On reconnect the client sends `lastSeq`. The relay replays from a ring buffer (default 180 s per symbol) or answers `resync` with the earliest bucket the client must re-request over REST.
- **The client classifies history bars, not the relay.** A response maps 1:1 onto `HistoryPage` (`api.ts`). A bar whose bucket ended by `asOf` is final, with revision `asOf`. A bar still open at `asOf` is a snapshot, with cutoff `cutoff` when the source states one, else `asOf − 5 s`.
- **`coverage` and `absentMeans`.** Coverage is the closed interval of buckets the source answered for. Twelve Data does not guarantee that a missing row means "no trades", so the relay sends `absentMeans: "unknown"` and empty slots render as *absent in source*, not as a quiet market.
- **`simulated`** is a property of the source (hello), not of the connection. It is shown even while the socket is healthy.
- Unknown `type` values are counted and ignored, so new message types can be added without breaking v1 clients.

## 4. Merge rules (the heart of R3)

**Definition.** A bucket's resolved bar is a pure function of the **set** of inputs it has received: final bars F, snapshots S and deduplicated ticks T. It is not a function of their order. The spec is `resolveBucket` in `packages/core/src/series/resolve.ts`. Its test vectors are in `fixtures/conformance/series/`. The property tests compare every store against an **independent oracle** that applies the spec to the grouped input set, with no store code involved.

1. **Identity and dedupe.** A tick's identity is its `id` if present, else `(ts, seq, p, size)`. A tick with an identity already seen for its bucket is a duplicate: counted, no effect. Twelve Data's stream is price updates, not trades, so collapsing identical updates is correct. A feed with real trades must send `id`.
2. **Order.** Ticks are totally ordered by `(ts, seq, p, size)`. Twelve Data stamps whole seconds, so `seq` (relay arrival order) breaks ties.
3. **Provisional bar** (from S and T, ignoring F):
   - Let s* be the snapshot with the greatest `asOf`.
   - `o` = s*.o if a snapshot exists, else the price of the minimum tick.
   - `h` = max(s*.h, all tick prices). `l` = min likewise.
   - `c` = the price of the maximum tick if that tick's `ts > s*.cutoff`, else s*.c. **Cutoff, not asOf:** a response's arrival time cannot prove which events the vendor included. Without a stated cutoff, `cutoff = asOf − 5 s`, so a tick the snapshot may have missed still sets the close. The final bar after the bucket closes reconciles any remaining doubt.
   - `v` = s*.v + Σ size of ticks with `ts > s*.asOf`, **summed in canonical tick order** so floating-point totals are exactly order-independent. NaN if no input carries volume.
4. **Final wins; the highest revision wins among finals.** Each final carries a source revision (`asOf` of the response). The highest revision wins, so a later downward correction is accepted (the first draft's "highest close wins" rejected those). Equal revisions tie-break deterministically. Disagreeing finals set **CONFLICT**. Ticks for a final bucket are recorded for provenance but cannot change OHLC.
5. **Flags.** FINAL, SNAPSHOT, TICKS, REVISED (the final differs from the provisional bar on o, h, l or c, relative tolerance 1e-9), CONFLICT. All are set functions, so they are order-independent too.
6. **Validation, not repair.** Bars with h < max(o, c), l > min(o, c), non-finite values, or `t` not aligned to the timeframe are dropped and counted. Ticks with non-finite or non-positive values are dropped and counted. The first build "repaired" bad bars by clamping, which hides vendor bugs; we surface them.
7. **One retention horizon for every path.** Only the newest `retainBuckets` buckets accept ticks, however the newest buckets arrived (ticks *or* history). A tick for an older bucket is dropped, counted as `ticksLateDropped`, and reported in `ChangeSet.needsRepair`, so the chart emits `needData("late-ticks")` and the feed backfills final bars. This is the one deliberately order-dependent rule. It trades unbounded memory for a repair path that reconnects already need.
8. **Compaction keeps the evidence.** A bucket leaving the horizon folds its ticks and snapshots into a *provisional* self-snapshot, never into the resolved final. A replayed or later final is therefore still compared against what live data said, and REVISED survives compaction. (The first draft froze the resolved bar, so an identical replayed final erased the marker. The review's test reproduced it.)
9. **Per-bucket event cap, independent of timeframe.** At most `maxTicksPerBucket` (default 2048) tick identities per bucket. Above it, the ticks fold into a self-snapshot whose cutoff is the newest folded tick. A duplicate older than the fold point can still not change close or volume. A daily bucket at 1 Hz therefore never holds 86,400 events.
10. **Resets are signalled.** `replaceHistory` always bumps the revision and returns `reset: true`, even when the new history is empty, so renderers drop stale content.

**Guarantees, tested.** For any permutation, duplication and batching of an input set within the horizon, every store equals the independent oracle, bars and flags included, with non-integer volumes. Delivering everything twice is a no-op. OHLC invariants hold, and bar times are strictly ascending. The review's four regressions (`pr1-review.test.ts`) and fixtures 01–11 pass.

## 5. Gaps, coverage and session calendars

- The **slot calendar** says which buckets *should* exist (ADR 0002). Built-in calendars: `24x7` (crypto), `24x5` (forex: Sunday 22:00 to Friday 22:00 UTC), `us-equity` (09:30–16:00 America/New_York, with DST rules and an injected holiday list). Exact session bounds are open question Q6.
- A slot with no bar is a **gap** of one of four kinds:

| Kind | Meaning | Rendered as |
|---|---|---|
| `missing` | No history response has covered it | Hatch + "missing" |
| `pending` | A backfill for it is in flight (`markPending`) | Animated hatch + "backfilling" |
| `absent-in-source` | A response covered it and returned no bar; the source does not say why | Light hatch + "not in source" |
| `no-trades` | The source guarantees absent means nothing traded (`absentMeans: "no-trades"`) | Flat muted tick + "no trades" |

- **The gap is in the model, not just the picture.** The crosshair on a gap slot reports `gap: {kind}` through the `crosshair` event. The same event carries `revision` (live-built vs final OHLC) and `pending`.
- **Verification through the public API.** `chart.digest(key, from, to)` returns expected slots, bars, missing slots, revised and conflict counts, and a hash over (t, o, h, l, c, v, **flags**). A convergence check compares it with the relay's digest of the same range. Because flags are hashed and missing slots counted, a range that "converged" by losing a bar or a revision marker does not match.

## 6. Transport, freshness and recovery

Three independent facts, never collapsed into one badge state:

| Fact | Source | Values |
|---|---|---|
| **Transport** | Feed state machine (`feed/session.ts`); any message, heartbeats included, counts as life | connecting, live, stale, reconnecting, resyncing, closed |
| **Quote freshness, per symbol** | Age of the newest tick for that series, against `staleAfterMs` (default 60 s; crypto can be quiet for tens of seconds) | fresh, quiet, stale, market-closed |
| **Source** | `hello.simulated`, market status | simulated or live data; market open or closed |

A healthy socket with a stalled symbol shows **transport live, quote stale**, which is exactly what a heartbeat-only design would hide.

Recovery:

```
connecting → (hello) → resyncing → (backfill done) → live ⇄ stale
                ↑                                      │
           reconnecting ← (socket closed / silence > deadMs)
```

- **Backoff.** min(30 s, 500 ms·2^attempt), full jitter, reset on reaching live.
- **Resync.** Request history from the last *final* bar before the disconnect to now, with the current series key. Merging is idempotent (§4), so overlaps are harmless. Ticks arriving meanwhile are applied normally.
- **Ownership.** The feed connection owns its socket, timers and fetches. It closes itself on the chart's `destroy` event; closing it never destroys the chart (`FeedConnection` in `feed/session.ts`).

## 7. Data hygiene and the honest threat model

**What we do:**
- **The vendor key never reaches the browser.** The relay holds it. The relay enforces a symbol allowlist, a per-client subscription cap, history limits (≤ 5,000 bars per request) and per-IP rate limits.
- **No raw series in globals or the DOM.** Data lives in `#private` fields. No `window.__chart`, no `data-*`, no logging of series.
- **Render only what the viewport needs.** The scene builder reads at most about one bucket per pixel column through LOD. Off-screen history is never converted to primitives.
- The optional accessibility summary exposes **aggregates only** (symbol, timeframe, last price, visible high and low, change), never per-bar data.

**What we cannot protect, stated plainly:**
- Anything rendered client-side can be extracted: canvas pixels, the WebSocket frames in DevTools, the JS heap. `#private` stops *accidental* coupling and casual scraping. It is not access control.
- Real protection lives server-side: entitlements, delays, rate limits and watermarking at the relay. The demo implements rate limits and the allowlist. Delayed-data enforcement is a documented extension point, not a claim.

## 8. Timeframe and symbol switching: series keys

- `setSeries` and `setTimeframe` return a fresh **`SeriesKey`** (symbol, timeframe, generation). Every data call names a key. Data for any key but the current one is dropped and counted (`staleDropped`). Without this, a slow 5m response landing after a switch back to 1m would merge into the 1m store, because 5m bucket times are also valid 1m times.
- **Initial load never loses live ticks.** The chart emits `needData("initial")`. Ticks that arrive before the response are applied immediately. The response is *merged* (`mergeHistory`), not used to replace the store.
- **Each timeframe is its own store**, filled from native history for that timeframe. Live ticks fan out to every *materialised* store whose key is current. Stores are evicted least recently used, keeping the active one plus 2.
- **Resampling** from a finer store happens only when the source lacks the interval, and only over ranges where the finer store has full coverage. Resampling cannot invent finer history (a 1m bar cannot produce 10s bars).
