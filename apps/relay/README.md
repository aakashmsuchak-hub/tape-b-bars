# apps/relay (WS7)

Node 22 service between Twelve Data and every client. It is the only process that holds `TWELVE_DATA_API_KEY`.

Responsibilities, specified in [docs/05-twelve-data.md](../../docs/05-twelve-data.md) and [docs/03-data-contracts.md](../../docs/03-data-contracts.md) §3:

- Upstream: one Twelve Data WebSocket (heartbeat every 10 s, silence watchdog) and single-flight REST `time_series` with `timezone=UTC` and credit guards.
- Downstream: protocol v1 over WebSocket (`hello`, `tick` with per-symbol `seq`, `bar`, `status`, `hb`, `resync`, `error`), resume from a replay ring, and `GET /v1/history` with `coverage` and snapshot authority.
- Safety: symbol allowlist, per-IP limits, origin check, key scrubbing in logs and errors.
- Simulator adapter when no key is configured (`FEED=sim`), always labelled as simulated.
- Serves `apps/demo/dist` and `/healthz`.

Not implemented yet. Configuration is listed in [docs/08-deploy-and-demo.md](../../docs/08-deploy-and-demo.md).
