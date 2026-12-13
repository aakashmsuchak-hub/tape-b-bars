# apps/demo (WS9)

The judged experience, in the Tape B Cloud identity ([brand](../../docs/brand.md)), built on the public API only:

- A live chart (BTC/USD 1m by default) with symbol and timeframe pickers, Agent Lens, technical studies, drawing tools and volatility-aware measurement.
- **Connection tests** cover duplicate, reorder, drop, partition, burst and relay-restart controls, with an ingest ledger and a **converged ✓** check against the relay's final bars.
- **Memory test** can create and destroy the chart ×100 with live counters for listeners, scheduler handles, canvases and heap.
- **Embeds:** `examples/esm.html`, `examples/script-tag.html`, `examples/iframe.html`, `examples/mobile.html`.

The demo script is in [docs/08-deploy-and-demo.md](../../docs/08-deploy-and-demo.md).
