# ADR 0007 · Relay owns the vendor; clients speak protocol v1

**Status:** Accepted · 2026-12-13

## Context
A Twelve Data key in the browser is a published key. Vendor messages carry whole-second timestamps and no sequence numbers, so clients cannot detect loss or order ties.

## Decision
A Node relay holds the key, normalises vendor data, assigns per-symbol `seq` and an `epoch`, keeps a replay ring for resume, and serves history with `coverage` and snapshot authority (`feed/protocol.ts`, [03-data-contracts](../03-data-contracts.md) §3).

## Alternatives considered
| Option | Why rejected |
|---|---|
| Browser connects to Twelve Data directly | Key exposure; no seq; credits burned per viewer |
| Server-Sent Events | No client→server subscribe on the same channel; WebSocket is also what Flutter clients use natively |
| Binary protocol | At 1 event per second per symbol, JSON costs nothing and is debuggable in DevTools during the demo |

## Consequences
A deployable server is required (Railway). The relay is also where real data protection (rate limits, allowlist, future delays) lives.
