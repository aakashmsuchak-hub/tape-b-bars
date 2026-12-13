# ADR 0002 · Slot-based time axis driven by session calendars

**Status:** Accepted · 2026-12-13

## Context
Two standard choices exist. A **time-proportional** axis shows nights and weekends as empty space. An **ordinal** (index) axis compresses them, but also silently compresses *missing data*: a lost minute vanishes. Highcharts exposes exactly this either/or switch (`ordinal`). The brief explicitly asks about "missing intervals", and the prior engine was index-based, so a gap was invisible.

## Decision
The x axis is indexed by **slots**: every bucket a `SlotCalendar` says *should* exist for the session. Closed-market time has no slots (compressed). A missing in-session bucket keeps its slot (visible gap). Future buckets have slots (live-edge whitespace, expected-move cone).

## Alternatives considered
| Option | Why rejected |
|---|---|
| Pure time axis | Weekend whitespace dominates intraday equity charts; users hate it |
| Pure index of loaded bars | Hides missing data; cannot place future projections correctly across sessions |
| Index plus "gap bars" inserted into the data | Pollutes the data model with fake bars; consumers must filter them |

## Consequences
- Calendars become a real component (WS2): DST, holidays, forex week boundaries.
- `slotOf` must be fast: O(1) for 24x7, O(log sessions) otherwise.
- Gap detection is free: expected slot minus store contents. This powers D1.
