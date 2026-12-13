# ADR 0010 · Reuse ideas, not code, from the first Tape B Bars build

**Status:** Accepted · 2026-12-13

## Context
`aakashmsuchak-hub/twelve-data-hackathon`, the first Tape B Bars build, has a working Canvas2D engine, a Twelve Data adapter and an MCP agent surface. Forking it would get pixels on screen fastest.

## Findings from inspection
| Component | Verdict | Reason |
|---|---|---|
| `client/chartEngine.ts` (2,877 lines) | **Do not fork** | DOM, input, scales, layout and painting live in one class: fails the separation and portability criteria by construction |
| `shared/candleBuffer.ts` | **Port the ideas** | Good columnar layout and LOD pyramid. But late ticks overwrite `close` regardless of timestamp, every late tick rebuilds the whole pyramid, invalid bars are silently "repaired", and duplicate ticks double-count volume |
| `shared/types.ts` timeframe math | **Port with fixes** | Calendar alignment for weeks and months is right. Generalised to `<n><unit>` with session anchors |
| `server/feeds/twelveDataAdapter.ts` | **Port the behaviours** | Heartbeat, silence watchdog, key scrubbing, single-flight history and credit guards are all proven. Rewrite against protocol v1 with seq, epoch, coverage and snapshot authority |
| MCP / agent surface, semantic digest | **Leave out** | Not in this brief (see ADR 0009) |

## Consequences
Slower first pixels than a fork, which is why M1 (vertical slice) is the first milestone. In exchange, every layer meets the architecture criteria from day one, and the known correctness bugs are not inherited.
