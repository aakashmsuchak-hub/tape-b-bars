# 05 · Twelve Data integration strategy

The library is feed-agnostic. Twelve Data enters only through `apps/relay`, which turns the vendor's API into wire protocol v1 ([03-data-contracts](03-data-contracts.md) §3).

## Why a relay, not a browser connection

1. **Key custody.** A browser-side key is a published key. This is the honest answer to the data-hygiene criterion.
2. **Normalisation.** Vendor quirks (string numbers, whole-second timestamps, zone-less datetime strings, no seq) are fixed once, server-side.
3. **Fan-out and credits.** One upstream WebSocket and single-flight REST serve every viewer. Credit guards protect the plan.
4. **Replay ring.** Resume after a client reconnect without touching the vendor.

## Upstream endpoints

| Purpose | Endpoint | Notes |
|---|---|---|
| Live prices | `wss://ws.twelvedata.com/v1/quotes/price` | `{"action":"subscribe","params":{"symbols":"BTC/USD,ETH/USD"}}`. Send `{"action":"heartbeat"}` every 10 s. Events are `{"event":"price","symbol","timestamp"(sec),"price","day_volume"?...}` |
| History | `GET /time_series?symbol=&interval=&outputsize=&end_date=&timezone=UTC&order=ASC` | **Always pass `timezone=UTC`.** `datetime` comes back as a zone-less string, in the exchange's zone by default. Verified on 13 Dec 2026: BTC/USD 1min returns `"2026-12-13 08:31:00"` |
| Usage | `GET /api_usage` | The plan in this workspace reports a 610 credits/minute limit (observed 13 Dec 2026). The relay still guards at a configurable budget |

Interval map: `1m→1min, 5m→5min, 15m→15min, 30m→30min, 1h→1h, 2h→2h, 4h→4h, 1d→1day, 1w→1week, 1M→1month`. Anything else is resampled client-side from the nearest finer native interval (§8 of data contracts).

## Normalisation rules (relay)

- `timestamp` (s) → `ts = timestamp * 1000`. `seq` is assigned per symbol in arrival order. `epoch` is a random id at relay start.
- **Volume.** Twelve Data sends no volume for crypto and forex, so `size` is omitted and REST `v` is null. For equities, `day_volume` is cumulative: the relay emits `size = max(0, day_volume − previous day_volume)` per symbol and resets at session start. Cumulative-to-delta happens in one place with ordered input (the upstream socket), so the client's additive merge stays correct. Open: verify `day_volume` cadence (Q3).
- **REST bars.** Parse the `datetime` string as UTC (we requested UTC). Convert numbers from strings. Send `asOf` = response time and `absentMeans: "unknown"` (Twelve Data does not guarantee that a missing row means no trades). Do **not** classify bars: the client decides final vs snapshot from `asOf` and bucket end, and uses a 5 s cutoff slack because Twelve Data states no cutoff.
- **Coverage.** The requested `[from, to]`, clipped to what the response could answer: if `outputsize` was exhausted, coverage starts at the first returned bar.
- **Market status.** The relay emits `status: market_closed` from the session calendar, so a closed market is never shown as "stale".

## Credit and failure policy

| Situation | Relay behaviour | Client sees |
|---|---|---|
| Upstream socket silent > 45 s | Replace the socket. Status `degraded` meanwhile | Badge: degraded. The stale overlay appears if silence exceeds the client threshold |
| Upstream down | Exponential backoff, status `upstream_down` | Badge: reconnecting. History still served from cache |
| Credit budget hit | Serve cached history, refuse new ranges with `error: rate_limited` | Gap stays `missing`, honestly |
| No API key configured | Simulator adapter, every message tagged simulated | Badge: **Simulated** |

## Symbols for the demo

On Sunday 13 Dec 2026, only crypto is live: BTC/USD and ETH/USD for the live demo. One US equity (e.g. AAPL) demonstrates session compression and the `market_closed` status. One forex pair demonstrates the no-volume path.

## Reuse from the prior entry

`twelve-data-hackathon/src/server/feeds/twelveDataAdapter.ts` already handles heartbeat, silence watchdog, key scrubbing in errors, single-flight history and credit buckets. WS7 ports those behaviours, rewritten against protocol v1, and adds seq, epoch, replay ring, coverage and snapshot authority (ADR 0010).
