# ADR 0016 · Volatility analysis: the σ ruler and the expected-move cone are one feature

**Status:** Accepted · 2026-12-13 · Supersedes the "conditional" status of the cone in ADR 0009 and docs/01-research.md D2

## Context
The σ ruler (WS8) answers a retrospective question: "was this move unusual given the volatility known when it started?". The owner asked for the prospective half, the expected-move cone, deferred at the review, built on the same calculations as one feature. It must be visually elegant, with distinguishable 1σ and 2σ bands and a configurable horizon. It must communicate uncertainty without implying direction.

## Decision
**One estimator.** Both halves use `estimateVolatility`: EWMA (λ = 0.94) of adjacent-slot log returns, completed bars only, at least 30 returns, with the ruler's forming-bar rule (`formingSlotOf`). Consequence, tested: a cone drawn from a ruler's start contains the ruler's end inside the kσ band exactly when |z| ≤ k.

**One model, stated on screen.** Driftless lognormal bands, P·e^{±kσ√n}, for k = 1, 2. The median path is flat at the origin close, drawn as a faint flat hairline. Every live cone carries the caption "σ x% per bar · n bars · no drift assumed".

**Two placements of the same cone.**
- **Live cone** (base layer, under the candles): from the last completed bar into future slots, re-anchoring once per bar, never per tick. `anchorTime` pins it to a past bar; later completed closes are then judged against the original forecast, and the first close outside 2σ is marked.
- **Ruler cone** (overlay layer): while measuring, a cone from the ruler's start to its end, so the ruler's "2.4σ" is visible as a position relative to the bands.

**Slots, not clock time.** n counts session-calendar slots, so a US equity cone jumps from Friday's close to Monday's open instead of spreading over the weekend.

**Honesty.** No cone when σ cannot be stated. A caption says why ("needs 30 completed returns (12 so far)", "zero volatility"), using the ruler's status vocabulary. No probabilities on the chart. The demo's help text gives the model's coverage (about 2 in 3, 19 in 20), explicitly "under the model".

**Visual language** (`scene/cone.ts`, `theme.cone`):
- **Colour:** a neutral silver mist on Obsidian, ink on Paper. Never the up blue or down violet: on this chart those hues mean direction.
- **Telling the bands apart:** three cues, not colour alone. Fill depth (the 1σ core over the 2σ shoulder), edge style (solid 1σ, dotted 2σ) and labels.
- **Fade:** fills fade along the horizon, a quiet cue that confidence thins with time.
- **Labels:** `+2σ $96,186.00`, tucked outside the edge they name and dropped rather than overlapped. On plots under 480 px they lose the price and the caption shortens.
- **Contrast:** edges meet 3:1 against the paper and the fills, and labels meet 4.5:1 (`cone.test.ts`).

**Layout.**
- **Live-edge room:** the live edge keeps horizon + 3 slots of whitespace, capped at 45% of the plot (35% on phones). Turning the cone off restores the default margin.
- **Autoscale:** the cone's visible 2σ band joins autoscale, as the moving averages do, so both bands keep their shape.

## Alternatives considered
| Option | Why rejected |
|---|---|
| A separate volatility model for the cone (GARCH, ATR, implied volatility) | Two estimators would let the ruler and cone disagree about the same σ. Implied volatility is not available from the feed |
| Normal (arithmetic) bands P ± kσ√n·P | Symmetric in price, but understates upside and allows negative prices at long horizons. Lognormal is the standard and costs nothing |
| Drift from recent returns | A drifted cone is a directional forecast. The brief for the feature is uncertainty, not direction |
| Brand cyan or violet for the bands | Reads as up or down on this chart |
| Gradient by stepping the area into segments | Antialiasing seams at segment joins. A single optional `fadeTo` on `area` is cleaner, and maps to Flutter's `LinearGradient` |
| Probability labels on the bands ("68%") | Invites reading the cone as a calibrated forecast. Coverage lives in the help text, qualified as a model statement |
| Re-anchor on every tick | The cone would jitter with the forming bar and could never be breached |

## Consequences
- **Public API, additive:** `ChartOptions.cone?: boolean | ConeOptions` (`horizon`, `anchorTime`, `withRuler`). Nothing existing changed.
- **Display list, additive:** `area.fadeTo?`, `polyline.dash?`. Hosts that ignore them still draw a correct, unfaded cone.
- **Theme:** `ChartTheme.cone` tokens. Any change must keep `cone.test.ts` contrast checks green.
- **Bundle:** core + canvas 38.33 KB min+gzip (budget 40 KB).
