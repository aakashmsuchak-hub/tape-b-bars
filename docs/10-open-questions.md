# 10 · Assumptions, dependencies, open questions and decision log

## Assumptions (made so work can start; each is cheap to reverse)

| # | Assumption | If wrong |
|---|---|---|
| A1 | Twelve Data is the expected live source | The relay adapter is swappable; library unaffected |
| A2 | Judges need a hosted live demo, plus the repo | Demo still useful locally |
| A3 | The repo will be made public for judging (created private) | Owner flips visibility |
| A4 | A Flutter port is future work; we must *enable* it, not ship it | A minimal Dart port of `resolve.ts` plus fixtures is about 1 day |
| A5 | Crypto (BTC/USD, ETH/USD) is the live demo instrument; equities are closed at weekends | Swap symbols in config |
| A6 | ~~Railway hosting~~ **Confirmed and live:** the `tape-b-bars-production` Railway service deploys this repo's `main` on every merge (Railway commit statuses; see [08](08-deploy-and-demo.md)) | – |

## External dependencies

| Dependency | Use | Risk |
|---|---|---|
| Twelve Data WS + REST | Live and history | Credits, quiet crypto periods, weekend closures. Mitigated by the simulator, caching and an honest badge |
| Railway (assumed) | Hosting | Fallback: static simulator build on GitHub Pages |
| Dev only: TypeScript 5.9, vitest 5, fast-check 4, esbuild, Playwright (preinstalled) | Build and test | None at runtime: core and canvas ship with zero dependencies |

## Open questions

| # | Question | Who decides | Blocking? |
|---|---|---|---|
| Q1 | Re-verify the ◐ claims in the research doc before quoting them on stage | WS9 / owner | No (demo script only) |
| Q2 | Submission rules. **Partly resolved:** transcripts are due by 19:12 (see [00](00-brief.md)). Still open: how the code and demo are submitted, and repo visibility | Owner | Yes |
| Q3 | Twelve Data `day_volume` cadence and reset time for equities; whether 1h bars for US equities anchor at 09:30 or 09:00 ET | WS7 (probe the API) | No |
| Q4 | Display-list encoding: plain objects vs packed `Float64Array` command buffer | WS4 + WS5 by benchmark | No (types hide it) |
| Q5 | ~~Relationship to the first build~~ **Resolved and done:** Tape B Bars (this repo) serves `tape-b-bars-production`; cutover observed from the PR #5 merge onward | – | – |
| Q6 | Exact session definitions: forex weekly open and close; US equity holidays and half-days (data source for the holiday list) | WS2 | No |
| Q7 | Plugin seam shape (`addLayer`) | WS4 | No |
| Q8 | `setTimeframe` when new-timeframe history arrives after the switch: show an empty slot range with a loading state, or keep old bars until ready? Leaning: keep the anchor, show a skeleton for ≤ 300 ms | WS3 | No |
| Q9 | ~~Product name~~ **Resolved:** Tape B Bars, with Tape B Cloud typography and palette ([brand](brand.md)). Repo rename to `tape-b-bars` is pending: GitHub settings writes are blocked from agent sessions, so the owner renames it in Settings | Owner | No |
| Q11 | ~~What the issued credentials unlock~~ **Resolved:** login and password are the owner's Twelve Data account (human only). The API key is the Twelve Data key: the session network secret for `api.twelvedata.com`, and the Railway variable at cutover | Owner | – |
| Q12 | Was the first build moved to a renamed service and the Claude connector retargeted before the cutover (ADR 0012 amendment)? Not verifiable from agent sessions; if not, the old connector now reaches this app's Agent Lens `/mcp` | Owner | No |
| Q13 | What is the "eval token" the transcript rules mention, and does anything in the build need it? | Owner | No |
| Q14 | Which time zone is "19:12"? Read as +04:00 (15:12 UTC) from the hackathon repo's commit stamp | Owner | Yes, for the schedule |
| Q15 | Custom domain: serve on `bars.tapeb.cloud` (Railway custom domain, Cloudflare DNS-only CNAME plus `_railway-verify` TXT, add the origin to `ALLOWED_ORIGINS`)? Steps in [08](08-deploy-and-demo.md) | Owner | No |
| Q10 | Should the relay enforce delayed data for unauthenticated viewers (entitlements)? Documented as an extension point for now | Owner | No |

## Decision log

Newest first. Reversals stay in the log: they are part of the argument.

| Date | Decision | Notes |
|---|---|---|
| 2026-12-13 | **Headless perf smoke test: median of warm, forced-dirty builds, not one cold sample** | The AC-PERF-02 smoke check in `headless.test.ts` timed a single first `renderNow()` and failed once in CI at 29.6 ms against a 20 ms ceiling (JIT warm-up and GC on a shared runner; passed on re-run). It now warms up, dirties the base layer with a live tick before each of 9 timed builds, asserts each build is fresh, and checks the median against the same 20 ms ceiling. The strict 4 ms budget stays gated by `npm run bench` (warm-up, 40-build mean and p95) |
| 2026-12-13 | **Deliberate cuts executed per priority list (`docs/06-workstreams.md`)** | Deferred `ColumnarSeriesStore` + LOD pyramid while shipping `ReferenceSeriesStore` capped at 5,000 bars (`bench/run.mjs` confirms viewport-bounded scene work at 61 primitives / 81 visible candles). Deferred optional expected-move cone, EMA plugin seam, extra chart modes (line/area), and D3 span-highlight animation; kept `24x7` crypto primary alongside `24x5`/`us-equity` calendars and protected anchored timeframe switching |
| 2026-12-13 | **Chaos soak provenance insight (`bench/chaos-soak.mjs`)** | Over 601.0 s (30% dup, 2 s reorder, 5% drop, 125 s partition, relay epoch restart), all 40/40 closed bars converged with 0 missing slots and 0 OHLCV mismatches. A 125 s partition inside the 180 s replay ring replayed ticks that under 5% drops honestly set `BarFlag.REVISED` (`hash 8da1a520`) while relay `finalStore` had `FINAL` only (`b73b2061`). Verified equivalent-provenance `ResyncMsg` + `/v1/history` backfill over 181.0 s (`--replay-ring-sec 45 --partition-sec 125`): 33/33 bars, 0 missing, 0 OHLCV mismatches, exact flags-inclusive hash matches on pre-history (`68ffe884`) and partitioned window (`1fbcc086`) |
| 2026-12-13 | **Demo script corrected from 3 min to 2 min (`docs/08-deploy-and-demo.md`)** | Condensed beat table to `0:00`–`2:00` covering live feed, feel + anchored 1m→5m switch, Replay integrity scenario, live chaos + separate badges, σ ruler, leak meter, mobile touch, and deliberate cuts |
| 2026-12-13 | **Expose `series` on `NeedDataEvent` and return `Unsubscribe` from `markPending`** | Keeps `SeriesKey` genuinely opaque so `connectFeed` obtains symbol/timeframe via public API only and clears pending indicators deterministically on failed or aborted fetches (ADR 0013) |
| 2026-12-13 | **Independent review (Codex, 8/10): accepted** | All four regression tests reproduced and now pass. Accepted: provisional-preserving compaction, one horizon rule, canonical volume summation, reset signalling, highest-revision finals with CONFLICT, snapshot cutoff, series keys against stale responses, merge-not-replace initial load, one-way feed ownership, transport vs per-symbol freshness, four honest gap kinds, public digest including flags and missing slots, revision detail in the crosshair, independent-oracle property tests, corrected competitor claims (LWC v5 `historicalUpdate` and whitespace; Highcharts `breaks`), no σ tail probability, pinned cone made conditional, deterministic gap scenario, per-bucket event cap, dynamic LOD levels |
| 2026-12-13 | **Review: chosen among its options** | Exact volume: canonical-order summation rather than scaled integers (no unit assumptions; exact for any finite sizes). Snapshot overlap: a 5 s cutoff slack plus post-close reconciliation, because Twelve Data states no cutoff |
| 2026-12-13 | Research claims corrected | "LWC can only update the newest bar" and "Highcharts offers either compression or gaps" were wrong (source checked). The originality claim is now integration and automation, not exclusive capability |
| 2026-12-13 | Implementation handed to Antigravity | Owner decision. This repo's agent work is limited to architecture and contracts |
| 2026-12-13 | Hold scope; compress the schedule | The hackathon README matched our brief word for word, so the design stands. A six-hour window changes the order of work, not the architecture. M1 ships on the reference store (correct by construction), and a cut list protects correctness, cleanup and honesty |
| 2026-12-13 | Keep the first build on a renamed service | Owner decision. The MCP agent features survive; this repo's scope is unchanged |
| 2026-12-13 | This build supersedes `tape-b-bars-production` | Owner decision. Same Railway service and domain; the service's source switches repos at M1. The first build stays the rollback until the new one passes the pre-demo checklist (ADR 0012) |
| 2026-12-13 | Repository renamed `tape-chart` → `tape-b-bars` | Done by the owner in GitHub settings; PR #1 carried over |
| 2026-12-13 | Brand violets adjusted: `#7a45d6` dark, `#9b6fd6` light | The first build's light pair was indistinguishable under deuteranopia (ΔE 1.5), and its dark down colour was at 2.84:1. Found by running a colour-vision validator rather than eyeballing (ADR 0011) |
| 2026-12-13 | Name: Tape B Bars, in the Tape B Cloud identity | Owner decision. Packages renamed to `@tape-b-bars/*`. The repo rename is a manual step: settings writes are blocked from agent sessions |
| 2026-12-13 | **Ticks for a final bucket are recorded, not ignored** | The first draft ignored them, which made the REVISED flag depend on arrival order. Found while writing the property tests; fixed before merge (ADR 0003) |
| 2026-12-13 | Vitest 5 over 3 | Vitest 4 failed to install (npm peer-resolution crash). Vitest 3 carried critical tinypool advisories. Vitest 5 installs clean with 0 vulnerabilities |
| 2026-12-13 | New engine, not a fork of the first Tape B Bars build | ADR 0010 |
| 2026-12-13 | Slot-based time axis | ADR 0002 |
| 2026-12-13 | Merge as a set function, with a reference oracle | ADR 0003 |

### Founder pass

The full-area history hatch overwhelmed startup and made an ordinary fetch look like a data fault. Keep recovery in the engine, move diagnostic tools below the chart and restrict optional gap marks to a thin band. Use the recovered space for Agent Lens, with explicit evidence and a bounded, private pairing. The market feed sets quote cadence. Seconds use observed ticks only.
