# 08 · Deployment and demonstration

## Deployment: live, and every merge to `main` deploys

Tape B Bars is deployed from this repository's `main` branch. Keep the deployment provider, service names, hostnames, and deployment history in private operational documentation.

**Consequences:**
- **A merge is a release.** Keep `main` releasable: CI (web checks, Flutter job) must be green before merging.
- **Check a deploy without Railway access** by reading the commit status on the merge commit:

  ```bash
  gh api repos/aakashmsuchak-hub/tape-b-bars/commits/<sha>/statuses
  ```

- **Rollback:** redeploy the previous deployment in Railway, or revert the merge on `main`. The revert deploys automatically.
- Deployment migrations and connector retargeting details are tracked outside the public repository.

### Custom domain

Configure custom domains, DNS verification records, TLS, allowed origins, and connector endpoints in private deployment documentation. Do not publish provider-specific targets or verification values.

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
| `ALLOWED_ORIGINS` | CORS and WebSocket origin check, comma-separated (include every public host) | unset = any origin |

- **Static fallback.** `apps/demo` also builds a simulator-only bundle (in-browser simulated feed, labelled) that can be hosted on GitHub Pages, in case the relay host is down during judging.

## Credentials: where each one lives

Credentials never enter the repository, client bundles, pull requests, chat transcripts, or screen recordings.

| Credential | Used by | Lives in | Notes |
|---|---|---|---|
| **Upstream API key** | Relay-only upstream access | A private deployment secret store; local development uses the gitignored `.env` file | Never log or expose it. Rotate it immediately if exposure is suspected |

If a credential lands somewhere it should not (a commit, a log, a screenshot), rotate it. Never try to scrub it from history.

## Submission checklist

- [ ] Production deployment verified; screen recording of a clean demo run saved privately.
- [ ] README links the intended public demo URL.
- [ ] Any transcripts are scrubbed, stored privately, and **never committed**.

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
