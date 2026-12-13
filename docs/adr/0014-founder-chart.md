# 0014 · Price and market structure first

The founder pass supersedes the fixed mono typography in ADR 0011 and the earlier exclusions of technical studies, line drawing and assisted markup. Keep blue/violet direction cues, use proportional UI text with tabular digits, default to paper and offer slate. Keep fault injection and diagnostics in a separate view.

Time/price anchors are portable across viewport changes. Store user drawings independently from model suggestions. Expose optional studies and line data on ChartOptions, an aggregate latest quote callback, and a completed line callback. This avoids a second history mirror or access to private data. One lower study at a time preserves vertical space on small screens. Choose SMA 50/200, Wilder RSI 14, MACD 12/26/9 and Chaikin Money Flow 20. Suppress volume-derived signals without actual volume. Second intervals use observations retained by the relay. Minute OHLC cannot establish the price path.
