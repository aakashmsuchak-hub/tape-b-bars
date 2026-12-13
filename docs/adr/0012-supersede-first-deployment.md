# ADR 0012 · Tape B Bars supersedes the first deployment

**Status:** Accepted · 2026-12-13 (owner decision)

## Context
The first Tape B Bars build (`twelve-data-hackathon`) runs on the Railway service `tape-b-bars-production`. It includes an MCP endpoint that a Claude connector uses. The owner decided that this engine supersedes that deployment.

## Decision
Reuse the same Railway service and domain. Switch its GitHub source from `twelve-data-hackathon` to `tape-b-bars` once the M1 gate passes on a preview. The old variables stay in place until the new build has been stable for a day, so rollback is a source switch. Cutover steps are in [08](../08-deploy-and-demo.md).

## Alternatives considered
| Option | Why rejected |
|---|---|
| New Railway service and domain | Loses the known URL and splits attention during judging |
| Cut over now, before M1 | The production URL would show an unfinished engine; the first build is better than nothing until the slice works |
| Merge the new engine into the old repo | Inherits the monolith and its merge bugs (ADR 0010) |

## Amendment (same day)
The owner chose to **preserve** the first build. It moves to a new, renamed Railway service before cutover, and the Claude connector is retargeted to that service's domain.

## Amendment 2 (13 Dec 2026, observed)
The cutover is done. The Railway service deploys this repository's `main` automatically; Railway's commit statuses report "Success - tape-b-bars-production.up.railway.app" on the PR #5, #7 and #8 merge commits. Whether step 0 (preserving the first build on its own service) happened is not visible from agent sessions; see Q12.

## Consequences
- The first build's `/mcp` agent endpoint moves with it to the renamed service. The connector must be retargeted, and the old URL stops serving MCP at cutover.
- Both services spend credits from the same Twelve Data key. The first build's own guards (55/min) stay in place, well inside the 610/min plan.
- The production `TWELVE_DATA_API_KEY` becomes the owner's personal key.
