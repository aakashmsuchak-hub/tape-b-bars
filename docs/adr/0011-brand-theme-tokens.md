# ADR 0011 · Tape B Cloud brand tokens in core, validated for colour vision

**Status:** Accepted · 2026-12-13

## Current palette

The founder approved the Obsidian and Paper values in [the brand table](../brand.md). They supersede the original colours and typography below. Obsidian remains the default. Each theme has one blue and one violet shared by all directional marks. Solid price labels use contrasting ink because violet text on the plot falls below 4.5 to 1. Browser tests verify both CSS and rendered canvas pixels.

## Context
The owner set the product name, Tape B Bars, and asked that the Tape B Cloud typography and palette be kept. The first Bars build used blue for up and violet for down. Its light theme pair (`#1467a8` / `#6d46a5`) turned out to be indistinguishable under deuteranopia (ΔE 1.5) and weak even for normal vision (12.2). Its dark down colour (`#6d3bb5`) sat at 2.84:1 against the background, below the 3:1 floor for graphic marks.

## Decision
- Theme tokens are a **core** contract (`scene/theme.ts`), so the web painter and a future Flutter painter render identical colours and type roles.
- Keep "blue rises, violet falls". Adjust only the violets: `#7a45d6` dark, `#9b6fd6` light. Both pass contrast and colour-vision checks (table in [brand](../brand.md)).
- IBM Plex Mono for every number on the chart; Inter for UI; the Baskerville stack for editorial text only.
- Direction is never colour-alone: ▲/▼ and signed change in the readout, plus an optional `hollow-up` candle style.

## Alternatives considered
| Option | Why rejected |
|---|---|
| Market-default green/red | Abandons the brand's signature, and red/green is the classic deuteranopia failure |
| Keep the first build's colours unchanged | Fails measured accessibility in both themes |
| Blue/orange (most CVD-robust pair) | Orange is the brand's warning colour; reusing it for "down" would make the integrity overlay ambiguous |
| Theme tokens only in the canvas package | A Flutter port would have to re-derive them; colours would drift between platforms |

## Consequences
CI guards contrast (`theme.test.ts`). Any future token change must re-run the colour-vision validator and update the table in [brand](../brand.md).

## Amendment (13 Dec 2026, owner direction)
Obsidian returns to the Tape B Cloud site's near-black: plot and page `#05060a`, raised surfaces `#0d1019`, rules `rgba(166,188,229,0.16)`. It replaces the interim blue-gray `#202936`. Candle contrast improves (up 8.95:1, down 5.21:1), and up/down colour-vision separation is unchanged (ΔE 12.6 worst case, 21.3 normal). The header wordmark uses the site's Baskerville stack, with self-hosted Libre Baskerville as the fallback and the B in `--up`.
