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

## Two-minute demo

Before starting, check /healthz and the source label. Use a liquid market with at least 120 completed candles. If demonstrating an external agent, connect the MCP client in advance and keep pairing tokens off screen.

| Time | Action | What to explain |
|---|---|---|
| 0:00 | Open BTC/USD in Tape B Obsidian and point to a marked level | Where did price repeatedly turn? Each square marks the candle that contributed evidence. |
| 0:15 | Open Agent Lens. Compare a repeated level with the 20-candle high, low and midpoint | The local analysis uses completed candles. Two neighboring bars on either side must confirm a swing. Sparse evidence can leave a line absent. |
| 0:35 | Show an external review if paired, or change the selected marks manually | The agent can read a derived snapshot, choose the lines and explain its decision. A private session limits its authority. Identify which path is running. |
| 0:55 | Choose Measure and drag between closes | How unusual was the move compared with volatility known at its start? No future returns enter that estimate. |
| 1:10 | Pan, zoom, draw a line and toggle moving averages. Switch from minutes to seconds | Each tick can change the current candle. Seconds use retained quotes. No interpolation fills gaps. |
| 1:30 | Run the short Replay and inspect the correction | Late data can restore a missing interval and revise an earlier candle. Show the before and after prices. |
| 1:45 | Open Developer tools and show the embed and cleanup tests | The same portable core drives each web host. The relay keeps the data key off the client. |
