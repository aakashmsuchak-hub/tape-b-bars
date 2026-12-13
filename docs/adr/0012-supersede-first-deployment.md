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

## Consequences
- The first build's `/mcp` agent endpoint goes away at cutover. The agent surface is out of scope for this brief (ADR 0009); whether to keep it elsewhere is Q12.
- The production `TWELVE_DATA_API_KEY` becomes the owner's personal key.
