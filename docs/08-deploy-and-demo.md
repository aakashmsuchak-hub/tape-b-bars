# 08 · Deployment and demonstration

## Deployment (assumed target: Railway, as for the prior entry; confirm Q2)

- **One service.** `apps/relay` serves the WebSocket, history REST, `/healthz`, and the static demo build (`apps/demo/dist`).
- **Dockerfile** (WS7): `node:22-slim` multi-stage, non-root user, healthcheck on `/healthz`.
- **Configuration:**

| Variable | Purpose | Default |
|---|---|---|
| `TWELVE_DATA_API_KEY` | Upstream key (secret, Railway variable only) | unset → simulator |
| `FEED` | `auto` \| `twelvedata` \| `sim` | `auto` |
| `ALLOWED_SYMBOLS` | Comma list | `BTC/USD,ETH/USD,AAPL,EUR/USD` |
| `CREDIT_BUDGET_PER_MIN` | REST guard | `55` |
| `REPLAY_RING_SECONDS` | Resume window | `180` |
| `ALLOWED_ORIGINS` | CORS and WS origin check | the deployed host |

- **Static fallback.** `apps/demo` also builds a simulator-only bundle (in-browser simulated feed, labelled) that can be hosted on GitHub Pages, in case the relay host is down during judging.

## Build chain

`esbuild` only: an ESM bundle and an IIFE bundle (`TapeChart` global) for the library, and a single bundle for the demo. `tsc --noEmit` for types. No Vite, no Babel, no framework. Build in under 1 s.

## Demo script (target 3 minutes; WS9 refines it)

| t | Beat | What judges see | Criterion |
|---|---|---|---|
| 0:00 | "Our own engine, about 40 KB, zero dependencies." | BTC/USD 1m live from Twelve Data; badge reads **Live** | Live feed |
| 0:15 | Feel | Wheel zoom anchored under the cursor, fling, axis-drag scale, crosshair readout; timeframe 1m → 5m keeps the place, with a span highlight | Scales, UX |
| 0:40 | **Chaos console**: duplicates 30%, reorder 2 s | Candles do not flicker or change; ledger counts duplicates; **converged ✓** | Edge cases |
| 1:00 | Kill the socket for 20 s | Badge: reconnecting → resyncing; hatched gap appears, then heals as backfill lands; bars with differences get revision marks | Reconnects, missing intervals, D1 |
| 1:30 | **σ ruler** on a recent leg | "+0.9% · 14 bars · 2.7σ"; expected-move cone on the live edge | D2 |
| 1:55 | **Leak meter**: create and destroy ×100 | Listeners, timers, frames and canvases return to 0; heap flat | Cleanup |
| 2:15 | Phone, or emulated device | Pinch, long-press crosshair, page still scrolls vertically | Mobile |
| 2:30 | Architecture slide (one diagram) and headless test running in Node | The same display list without a browser | Portability |
| 2:50 | "What we left out and why" | Three lines from the research doc | Decision-making |

**Before going on:** check the relay health and badge (Live, not Simulated); have BTC/USD and ETH/USD ready (only crypto trades on weekends); keep a screen recording of a clean run as backup; keep keys off screen.
