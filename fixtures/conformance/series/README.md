# Conformance fixtures: series merge

Language-neutral test vectors for the merge rules in
`packages/core/src/series/resolve.ts` and `docs/03-data-contracts.md` §4.
Every store implementation (the TypeScript reference, the columnar store
from WS1, a future Dart port) must pass all of them.

## Format

```jsonc
{
  "name": "01-duplicate-ticks",
  "description": "what the case proves",
  "timeframe": "1m",
  "retainBuckets": 8,            // optional, default 8
  "steps": [                     // applied in order, each step is one API call
    { "setHistory": [[t, o, h, l, c, v|null], ...] },
    { "ticks": [{ "ts": ms, "p": price, "seq"?: n, "size"?: n, "id"?: "..." }] },
    { "bars": [{ "bar": [t, o, h, l, c, v|null], "authority": "final"|"snapshot", "asOf"?: ms }] }
  ],
  "expect": {
    "bars": [[t, o, h, l, c, v|null, ["FINAL"|"SNAPSHOT"|"TICKS"|"REVISED", ...]]],
    "stats": { "ticksApplied": n, ... }   // only the listed counters are checked
  }
}
```

`t` is Unix seconds, `ts` and `asOf` are Unix milliseconds, `null` volume means
"feed has no volume" (NaN in memory).
