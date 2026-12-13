# Brand: Tape B Bars, in the Tape B Cloud identity

**Name.** *Tape B Bars*, always written in full with spaces and capitals. Package scope `@tape-b-bars/*`, script-tag global `TapeBBars`, repository `tape-b-bars`.

**Source of truth.** Tape B Bars uses the founder-approved palette below. The original Tape B Cloud references include `src/styles/global.css` (palette), `src/theme/theme.mjs` (light theme and plot tokens), `src/styles/typography-system.css` (editorial serif and type scale). The chart tokens live in `packages/core/src/scene/theme.ts`. Keep the CSS variables in apps/demo/styles.css in sync. The browser tests check both surfaces.

## Palette

### Tape B Obsidian and Paper

Obsidian is the default and matches the Tape B Cloud site: page and plot `#05060a`, raised panels `#0d1019` (the site's `--bg`, `--panel` and `--plot-paper`). An interim blue-gray canvas (`#202936`) was replaced at the owner's direction on 13 Dec 2026; on near-black the candles gain contrast (up 8.95:1, down 5.21:1) and their colour-vision separation is unchanged. Paper is available in chart settings.

| Theme | Plot | Surface | Up | Down | Contrast up / down | Minimum simulated ΔE | Normal ΔE |
|---|---|---|---|---|---|---|---|
| Obsidian | #05060A | #0D1019 | #21B7FF | #9665EF | 8.95 / 5.21 | 12.6 | 21.3 |
| Paper | #FBFAF7 | #FFFFFF | #1467A8 | #9B6FD6 | 5.69 / 3.57 | 9.2 | 18.2 |

Checked against WCAG luminance and OKLab distance ×100 after the Machado full-severity protan, deutan and tritan simulations in linear RGB. Keep the hollow-up option as a second direction cue.

Use the same directional colours for candles, wicks, the change badge, volume and histograms. Support and rising lines use blue. Resistance and falling lines use violet. The 50 and 200 candle averages use blue and violet respectively. Keep small text on solid violet legible with #101624. The plot and axis gutter use the same backgrounds as the page and raised panels.

## Typography

Use proportional system sans for the interface, dates, prices and chart labels. Use 12 px numeric labels and measure the rendered font directly. The shell uses tabular digits for ticking prices. Editorial titles use a traditional serif.

## Voice

The same as Tape B Cloud: plain words, honest states. Labels say **Live**, **Simulated**, **Stale · 12 s**, **Reconnecting**, **Gap · backfilling**, **Revised**. No hype on screen. The research and the ADRs carry the argument.

## Assets

- Icon: `tape-b-icon.png` from the first Bars build (`twelve-data-hackathon/src/client/public/`), copied by WS9.
- No third-party logos. "Data from Twelve Data" appears as plain text attribution next to the live badge.

## Expected-move cone (ADR 0016)

A neutral silver mist on Obsidian (`rgba(233,238,247,·)`), ink on Paper (`rgba(36,33,38,·)`). Never the up blue or down violet: the cone shows uncertainty, not direction. 1σ and 2σ are told apart by fill depth, edge style (solid vs dotted) and label, never by hue. Fills fade toward the horizon. Edges meet 3:1 against the paper and the fills; labels meet 4.5:1 (`packages/core/test/cone.test.ts`). The first close outside 2σ of a pinned cone uses the warning colour, as every integrity signal does.
