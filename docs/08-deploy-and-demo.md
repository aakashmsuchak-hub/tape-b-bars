# 08 · Deployment and demonstration

## Deployment: replaces `tape-b-bars-production` (ADR 0012)

Tape B Bars takes over the existing Railway service and its domain, `tape-b-bars-production.up.railway.app`. The first build (`twelve-data-hackathon`) keeps serving until cutover.

### Cutover checklist (owner, in Railway; agents cannot reach Railway)

0. **Preserve the first build.** Create a new Railway service from `twelve-data-hackathon` (suggested name `tape-b-bars-classic`). Copy its variables (`TWELVE_DATA_API_KEY`, `AGENT_API_KEY`, `FEED_MODE`, limits). Deploy it and check `/healthz`. Then retarget the Claude connector to `https://<classic-domain>/mcp?key=…`, and confirm Claude can list sessions there.
1. **Gate.** On a preview deploy of this repo: M1 vertical slice works, `/healthz` is green, the badge reads **Live**, and the leak and convergence checks pass.
2. **Variables.** Set `TWELVE_DATA_API_KEY` to the personal key, set `FEED=auto`, and add `ALLOWED_SYMBOLS` and `ALLOWED_ORIGINS=https://tape-b-bars-production.up.railway.app`. Leave `AGENT_API_KEY` until step 5.
3. **Source.** Switch the service's GitHub source from `twelve-data-hackathon` to `tape-b-bars` (`main`). The Dockerfile path and healthcheck path stay `Dockerfile` and `/healthz`.
4. **Verify** on the production domain: the pre-demo checklist below.
5. **Clean up** after one stable day: remove `AGENT_API_KEY` from the production service only. `twelve-data-hackathon` stays live on the classic service; do not archive it.

**Rollback:** point the service's source back to `twelve-data-hackathon` and redeploy. Its variables are untouched until step 5, so it comes back as it was.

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

## Credentials: where each one lives

The owner has personal credentials: a login, a password and an API key. Each one has exactly one home, and none of them ever enters the repository, a client bundle, a PR, a chat transcript or a screen recording.

| Credential | Used by | Lives in | Notes |
|---|---|---|---|
| **API key** (Twelve Data) | The relay only: REST `time_series` and the price WebSocket | **Production:** the Railway service variable `TWELVE_DATA_API_KEY`. **Local:** `apps/relay/.env` (gitignored; template in `.env.example`). **Cloud agent sessions:** the environment's network secret for `api.twelvedata.com` (set on 13 Dec 2026), sent by the proxy as `Authorization: apikey …` so agents never see the value. Code that insists on a key variable gets the placeholder `proxy-injected` | The WebSocket authenticates with `?apikey=` in its URL, so the relay scrubs keys from every log line and error (a test greps for it, AC-HYG-03). The proxy covers `api.twelvedata.com` only, so agents test the socket path against recorded fixtures, and the live socket is exercised by the deployed relay |
| **Login + password** | People only: the owner's **Twelve Data account** (dashboard: usage, plan, key rotation) | The owner's password manager | No code path, environment variable or agent needs them. If the key is ever exposed, rotate it in the dashboard and update both homes of the key |

If a credential lands somewhere it should not (a commit, a log, a screenshot), rotate it. Never try to scrub it from history.

## Submission checklist (by 19:12; Q14)

- [ ] Production cut over and verified; screen recording of a clean demo run saved.
- [ ] Repo `tape-b-bars` made public (owner); README links the live URL.
- [ ] Transcripts: every session for the task, raw, in `ai-transcripts/` (e.g. `claude-code-1.jsonl`), secrets replaced with `REDACTED`, zipped, uploaded. **Never committed.** Cloud sessions keep their JSONL in the container, not in the local `~/.claude`: ask the session for its file before it ends.

## Build chain

`esbuild` only: an ESM bundle and an IIFE bundle (`TapeBBars` global) for the library, and a single bundle for the demo. `tsc --noEmit` for types. No Vite, no Babel, no framework. Build in under 1 s.

## Demo script (target 3 minutes; WS9 refines it)

| t | Beat | What judges see | Criterion |
|---|---|---|---|
| 0:00 | "Our own engine, about 40 KB, zero dependencies." | BTC/USD 1m live from Twelve Data; badge reads **Live** | Live feed |
| 0:15 | Feel | Wheel zoom anchored under the cursor, fling, axis-drag scale, crosshair readout; timeframe 1m → 5m keeps the place, with a span highlight | Scales, UX |
| 0:40 | **Integrity first (flagship).** Switch to the labelled *Replay* tab: the scripted scenario withholds one minute and delays its backfill | A hatched "missing" slot → "backfilling" → repaired; one bar gets a revision mark, and hovering it shows live-built vs final OHLC; digest reads **repaired ✓** | Edge cases, missing intervals, D1 |
| 1:05 | Back to the live tab: chaos console, duplicates 30%, reorder 2 s, kill the socket | Candles do not change; badge shows transport and quote freshness separately; ledger counts duplicates and stale responses | Reconnects, duplicates, out-of-order |
| 1:30 | **σ ruler** on a recent leg | "+0.9% · 14 bars · 2.7σ", σ as of the start point; the cone only if it shipped | D2 |
| 1:55 | **Leak meter**: create and destroy ×100 | Listeners, timers, frames and canvases return to 0; heap flat | Cleanup |
| 2:15 | Phone, or emulated device | Pinch, long-press crosshair, page still scrolls vertically | Mobile |
| 2:30 | Architecture slide (one diagram) and headless test running in Node | The same display list without a browser | Portability |
| 2:50 | "What we left out and why" | Three lines from the research doc | Decision-making |

**Before going on:** check the relay health and badge (Live, not Simulated); have BTC/USD and ETH/USD ready (only crypto trades on weekends); keep a screen recording of a clean run as backup; keep keys off screen.
