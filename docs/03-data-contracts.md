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
{"type":"hello","v":1,"epoch":"r-7f3a","serverTime":1797148801234,"heartbeatMs":10000}
{"type":"tick","sym":"BTC/USD","ts":1797148801000,"p":48412.7,"seq":1042}
{"type":"bar","sym":"BTC/USD","tf":"1m","t":1797148740,"o":48420.1,"h":48431,"l":48401.2,"c":48412.7,"v":null,"authority":"final"}
{"type":"status","sym":"AAPL","state":"market_closed"}
{"type":"hb","serverTime":1797148811234}
{"type":"resync","sym":"BTC/USD","fromTime":1797148500}
{"type":"error","code":"rate_limited","message":"too many subscriptions"}

// client → server
{"type":"subscribe","syms":["BTC/USD"],"resume":{"epoch":"r-7f3a","lastSeq":{"BTC/USD":1042}}}
{"type":"unsubscribe","syms":["BTC/USD"]}
```

```
GET /v1/history?sym=BTC%2FUSD&tf=1m&to=1797148800&limit=500
→ {"sym":"BTC/USD","tf":"1m","asOf":1797148801234,
   "coverage":{"from":1797118860,"to":1797148740},
   "bars":[[1797118860,48100.2,48120,48090.5,48110,null], ...],
   "exhausted":false}
```

Rules:

- **`seq`** is per symbol, per relay epoch, and strictly increases by 1. A jump means the client missed events: it resyncs without dropping the socket.
- **`epoch`** changes when the relay restarts. Resume state from another epoch is discarded.
- **Resume.** On reconnect the client sends `lastSeq`. The relay replays from a ring buffer (default 180 s per symbol) or answers `resync` with the earliest bucket the client must re-request over REST.
- **`coverage`** marks the closed interval of buckets a history response is authoritative for. An expected slot inside coverage with no bar is *confirmed-empty*.
- **Bars from REST are `final`**, except the newest one when its bucket is still forming. That one is sent as `snapshot` with `asOf` = response time.
- Unknown `type` values are counted and ignored, so new message types can be added without breaking v1 clients.

## 4. Merge rules (the heart of R3)

**Definition.** A bucket's resolved bar is a pure function of the **set** of inputs it has received: final bars F, snapshots S and deduplicated ticks T. It is not a function of their order. The spec is `resolveBucket` in `packages/core/src/series/resolve.ts`; its test vectors are in `fixtures/conformance/series/`.

1. **Identity and dedupe.** A tick's identity is its `id` if present, else `(ts, seq, p, size)`. A tick with an identity already seen for its bucket is a duplicate: counted, no effect. Twelve Data's stream is price updates, not trades, so collapsing identical updates is correct. A feed with real trades must send `id`.
2. **Order.** Ticks are totally ordered by `(ts, seq, p)`. Twelve Data stamps whole seconds, so `seq` (relay arrival order) breaks ties.
3. **Provisional bar** (from S and T, ignoring F):
   - Let s* be the snapshot with the greatest `asOf`.
   - `o` = s*.o if a snapshot exists, else the price of the minimum tick.
   - `h` = max(s*.h, all tick prices). `l` = min likewise.
   - `c` = the price of the maximum tick if that tick's `ts > s*.asOf`, else s*.c.
   - `v` = s*.v + Σ size of ticks with `ts > s*.asOf` (all ticks if there is no snapshot). NaN if no input carries volume.
4. **Final wins.** If F is non-empty, the bar is the final (deterministic pick if several disagree). Ticks for a final bucket are recorded for provenance but cannot change OHLC.
5. **Flags.** FINAL if F ≠ ∅. SNAPSHOT if S ≠ ∅. TICKS if T ≠ ∅. REVISED if the final differs from the provisional bar on any of o, h, l, c (relative tolerance 1e-9). All flags are set functions, so they are order-independent too.
6. **Validation, not repair.** Bars with h < max(o, c), l > min(o, c), non-finite values, or `t` not aligned to the timeframe are dropped and counted. Ticks with non-finite or non-positive values are dropped and counted. The prior engine "repaired" bad bars by clamping, which hides vendor bugs; we surface them.
7. **Retention horizon.** Only the newest `retainBuckets` buckets keep per-event state. A tick for an older, compacted bucket is dropped and counted as `ticksLateDropped`: the feed layer responds by backfilling that range with final bars. This is the one deliberately order-dependent rule. It trades unbounded memory for a repair path that is already needed for reconnects.

**Guarantees, property-tested** (`packages/core/test/series.property.test.ts`): for any permutation, duplication and batching of an input set within the horizon, the store converges to identical bars and flags. Delivering everything twice is a no-op. OHLC invariants hold. Bar times are strictly ascending.

## 5. Gaps, coverage and session calendars

- The **slot calendar** says which buckets *should* exist (ADR 0002). Built-in calendars: `24x7` (crypto), `24x5` (forex: Sunday 22:00 to Friday 22:00 UTC), `us-equity` (09:30–16:00 America/New_York, with DST rules and an injected holiday list). Exact session bounds are open question Q6.
- A slot with no bar is a **gap**:
  - `missing`: no coverage claims it.
  - `pending`: a backfill for it is in flight.
  - `confirmed-empty`: inside a history response's `coverage` with no bar.
- **The gap is in the model, not just the picture**: the crosshair on a gap slot reports `gap: {kind}` through the `crosshair` event.

## 6. Reconnects and resync (feed session)

The transition table is in `packages/core/src/feed/session.ts`. In short:

```
connecting → (hello) → resyncing → (backfill done) → live ⇄ stale
                ↑                                      │
           reconnecting ← (socket closed / silence > deadMs)
```

- **Backoff.** min(30 s, 500 ms·2^attempt), full jitter, reset on reaching live.
- **Stale.** No message for 3× heartbeat (30 s): state becomes `stale` and the integrity overlay dashes the price line. Dead after 6×: the socket is replaced. This catches the "open but silent" socket the prior adapter's watchdog was written for.
- **Resync.** Request history from the last *final* bar before the disconnect to now. Merging that history is idempotent (§4), so overlapping ranges are harmless. Only then declare `live`. Ticks that arrive during resync are applied normally: order does not matter.

## 7. Data hygiene and the honest threat model

**What we do:**
- **The vendor key never reaches the browser.** The relay holds it. The relay enforces a symbol allowlist, a per-client subscription cap, history limits (≤ 5,000 bars per request) and per-IP rate limits.
- **No raw series in globals or the DOM.** Data lives in `#private` fields. No `window.__chart`, no `data-*`, no logging of series.
- **Render only what the viewport needs.** The scene builder reads at most about one bucket per pixel column through LOD. Off-screen history is never converted to primitives.
- The optional accessibility summary exposes **aggregates only** (symbol, timeframe, last price, visible high and low, change), never per-bar data.

**What we cannot protect, stated plainly:**
- Anything rendered client-side can be extracted: canvas pixels, the WebSocket frames in DevTools, the JS heap. `#private` stops *accidental* coupling and casual scraping. It is not access control.
- Real protection lives server-side: entitlements, delays, rate limits and watermarking at the relay. The demo implements rate limits and the allowlist. Delayed-data enforcement is a documented extension point, not a claim.

## 8. Timeframe switching: where bars come from

- **Each timeframe is its own store**, filled from native vendor history for that timeframe. Live ticks fan out to every *materialised* store, so a switch back is instant and correct.
- **Resampling** from a finer store is used only when the vendor lacks the interval (e.g. 2m, 10s). It applies the same merge rules with final bars as inputs. Partial coverage at the edges is marked.
- **Store eviction.** Least recently used, keeping the active timeframe plus 2. This keeps memory bounded when users click through timeframes.
- **Open choice for WS1:** whether derived stores share the base store's columns through views or copy. Decide by benchmark.
