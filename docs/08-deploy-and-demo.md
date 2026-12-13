# 08 · Deployment and demonstration

## Deployment: live, and every merge to `main` deploys

Tape B Bars runs on the Railway service `tape-b-bars-production`, which deploys this repository's `main` automatically. Each merge commit receives a Railway status: "Tape B Bars - tape-b-bars", then "Success - tape-b-bars-production.up.railway.app". The cutover planned in ADR 0012 is therefore done. Railway statuses show deploys of this repo from at least the PR #5 merge (`2101e8f`), and PR #7 and PR #8 deployed the same way on 13 Dec 2026.

**Consequences:**
- **A merge is a release.** Keep `main` releasable: CI (web checks, Flutter job) must be green before merging.
- **Check a deploy without Railway access** by reading the commit status on the merge commit:

  ```bash
  gh api repos/aakashmsuchak-hub/tape-b-bars/commits/<sha>/statuses
  ```

- **Rollback:** redeploy the previous deployment in Railway, or revert the merge on `main`. The revert deploys automatically.
- **Unknown:** whether the first build (`twelve-data-hackathon`) was moved to its own service before the switch (Q12). If not, the old "Tape-b-bars-production" Claude connector now points at this app, whose `/mcp` serves Agent Lens rather than the first build's tools.

### Custom domain on tapeb.cloud (Q15)

Proposed host: **`bars.tapeb.cloud`**. The apex and `www` serve the Cloudflare-hosted site; `auth`, `staging` and `downloads` are taken. The steps happen in Railway and Cloudflare; no code change is needed.

1. **Railway** → service → Settings → Networking → **Custom Domain** → `bars.tapeb.cloud`. Railway shows a CNAME target and a `_railway-verify` TXT value.
2. **Cloudflare DNS** for tapeb.cloud: add `CNAME bars → <target>.up.railway.app` and `TXT _railway-verify.bars → <value>`. Railway needs both records; without the TXT the domain does not verify (404 or 525).
   - **DNS-only (grey cloud) is recommended.** Railway issues and renews the certificate, and WebSockets pass straight through. The zone's TLS settings stay untouched.
   - If you want Cloudflare's proxy (orange cloud), Railway's docs require SSL/TLS mode **Full** (not Full strict) with Universal SSL on. That mode is zone-wide, so scope it to `bars.tapeb.cloud` with a Configuration Rule rather than changing it for the whole site.
3. **Railway variable `ALLOWED_ORIGINS`:** add `https://bars.tapeb.cloud`, comma-separated, and keep the Railway origin. Browsers always send an Origin header on WebSocket upgrades, and the relay rejects origins not in the list. If this step is missed, the page loads but never streams prices. If `ALLOWED_ORIGINS` is unset, the relay accepts any origin.
4. **Verify** `https://bars.tapeb.cloud/healthz`, then the pre-demo checklist below. The `*.up.railway.app` address keeps working, so existing links and connectors do not break. Point Claude connectors at the new host when convenient.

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
| `ALLOWED_ORIGINS` | CORS and WebSocket origin check, comma-separated (include every public host, e.g. the Railway address and `https://bars.tapeb.cloud`) | unset = any origin |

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
