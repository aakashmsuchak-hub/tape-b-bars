# 10 · Assumptions, dependencies, open questions and decision log

## Assumptions (made so work can start; each is cheap to reverse)

| # | Assumption | If wrong |
|---|---|---|
| A1 | Twelve Data is the expected live source | The relay adapter is swappable; library unaffected |
| A2 | Judges need a hosted live demo, plus the repo | Demo still useful locally |
| A3 | The repo will be made public for judging (created private) | Owner flips visibility |
| A4 | A Flutter port is future work; we must *enable* it, not ship it | A minimal Dart port of `resolve.ts` plus fixtures is about 1 day |
| A5 | Crypto (BTC/USD, ETH/USD) is the live demo instrument; equities are closed at weekends | Swap symbols in config |
| A6 | Railway hosting, as with the prior entry | Dockerfile runs anywhere |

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
| Q2 | Submission rules: format, deadline, video, repo visibility, hosting constraints. **The brief we have contains none** | Owner | Yes, for scheduling |
| Q3 | Twelve Data `day_volume` cadence and reset time for equities; whether 1h bars for US equities anchor at 09:30 or 09:00 ET | WS7 (probe the API) | No |
| Q4 | Display-list encoding: plain objects vs packed `Float64Array` command buffer | WS4 + WS5 by benchmark | No (types hide it) |
| Q5 | This repo is the from-scratch Tape B Bars engine. Does it replace the first build (`twelve-data-hackathon`, deployed at tape-b-bars-production) as the submission and on that Railway service, or deploy alongside it? | Owner | Yes, for deployment |
| Q6 | Exact session definitions: forex weekly open and close; US equity holidays and half-days (data source for the holiday list) | WS2 | No |
| Q7 | Plugin seam shape (`addLayer`) | WS4 | No |
| Q8 | `setTimeframe` when new-timeframe history arrives after the switch: show an empty slot range with a loading state, or keep old bars until ready? Leaning: keep the anchor, show a skeleton for ≤ 300 ms | WS3 | No |
| Q9 | ~~Product name~~ **Resolved:** Tape B Bars, with Tape B Cloud typography and palette ([brand](brand.md)). Repo rename to `tape-b-bars` is pending: GitHub settings writes are blocked from agent sessions, so the owner renames it in Settings | Owner | No |
| Q11 | What exactly do the issued login and password unlock (Twelve Data dashboard, hackathon portal, both)? Is the issued API key a different plan from the key already configured, with different credit limits or WebSocket entitlements? | Owner | No |
| Q10 | Should the relay enforce delayed data for unauthenticated viewers (entitlements)? Documented as an extension point for now | Owner | No |

## Decision log

Newest first. Reversals stay in the log: they are part of the argument.

| Date | Decision | Notes |
|---|---|---|
| 2026-12-13 | Brand violets adjusted: `#7a45d6` dark, `#9b6fd6` light | The first build's light pair was indistinguishable under deuteranopia (ΔE 1.5), and its dark down colour was at 2.84:1. Found by running a colour-vision validator rather than eyeballing (ADR 0011) |
| 2026-12-13 | Name: Tape B Bars, in the Tape B Cloud identity | Owner decision. Packages renamed to `@tape-b-bars/*`. The repo rename is a manual step: settings writes are blocked from agent sessions |
| 2026-12-13 | **Ticks for a final bucket are recorded, not ignored** | The first draft ignored them, which made the REVISED flag depend on arrival order. Found while writing the property tests; fixed before merge (ADR 0003) |
| 2026-12-13 | Vitest 5 over 3 | Vitest 4 failed to install (npm peer-resolution crash). Vitest 3 carried critical tinypool advisories. Vitest 5 installs clean with 0 vulnerabilities |
| 2026-12-13 | New engine, not a fork of the first Tape B Bars build | ADR 0010 |
| 2026-12-13 | Slot-based time axis | ADR 0002 |
| 2026-12-13 | Merge as a set function, with a reference oracle | ADR 0003 |
