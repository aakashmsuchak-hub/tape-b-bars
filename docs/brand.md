# Brand: Tape B Bars, in the Tape B Cloud identity

**Name.** *Tape B Bars*, always written in full with spaces and capitals. Package scope `@tape-b-bars/*`, script-tag global `TapeBBars`, repository `tape-b-bars`.

**Source of truth.** The Tape B Cloud site (`aakashmsuchak-hub/tapeb-site`): `src/styles/global.css` (palette), `src/theme/theme.mjs` (light theme and plot tokens), `src/styles/typography-system.css` (editorial serif and type scale). The chart's tokens live in `packages/core/src/scene/theme.ts`. Change them there, and only after re-running the checks below.

## Palette

### UI (demo shell), taken unchanged from the site

| Token | Dark (obsidian) | Light (paper) | Use |
|---|---|---|---|
| `--bg` | `#05060a` | `#f6f0e6` | Page |
| `--panel` | `#0d1019` | `#fff9f0` | Panels, chart paper (light) |
| `--panel-strong` | `#121624` | `#fffdf7` | Raised surfaces |
| `--text` | `#f5f7fb` | `#242126` | Primary ink |
| `--muted` | `#a6adbd` | `#625c55` | Secondary ink |
| `--faint` | `#6f778a` | `#6c6258` | Tertiary ink, meta |
| `--line` | `rgba(166,188,229,.16)` | `#d8ccba` | Rules |
| `--blue` | `#21b7ff` | `#1467a8` | Primary accent, rising |
| `--cyan` | `#68e6ff` | `#126b83` | Focus, highlights |
| `--violet` | `#8e57ff` | `#6d46a5` | Secondary accent, falling |
| `--orange` / `--vermilion` | `#ff8a36` | `#a64730` | Warnings (stale, gaps), always with a label |
| `--gold` | `#dfb467` | `#805c29` | Revision markers |

### Chart, derived from the palette and validated

Tape B's signature is **blue rises, violet falls**, not the market-default green and red. We keep it, and we checked it. Contrast is WCAG against the plot background. ΔE is OKLab ×100 between the up and down colours under simulated colour-vision deficiency; the target is ≥ 8, and ≥ 15 for normal vision.

| Theme | Up | Down | Contrast up / down | CVD ΔE (worst) | Normal ΔE | Verdict |
|---|---|---|---|---|---|---|
| Dark, as in the first Bars build | `#21b7ff` | `#6d3bb5` | 8.95 / **2.84** | 25.8 | 31.1 | Down body below 3:1 |
| **Dark, adopted** | `#21b7ff` | `#7a45d6` | 8.95 / 3.52 | 20.9 | 27.6 | Pass |
| Light, as in the first Bars build | `#1467a8` | `#6d46a5` | 5.67 / 6.54 | **1.5** | **12.2** | Fail: indistinguishable for deuteranopes, weak for everyone |
| **Light, adopted** | `#1467a8` | `#9b6fd6` | 5.67 / 3.56 | 9.2 | 18.2 | All checks pass |

One flag is accepted on purpose. The validator's lightness band (designed for *categorical* series fills) flags `#21b7ff` as too light. Up and down are a two-pole encoding, not categories, and `#21b7ff` is the brand's signature colour, so we keep it. Direction is never colour-alone:
- The crosshair readout always shows ▲ or ▼ and the signed change in text.
- `candleStyle: "hollow-up"` draws rising bodies as outlines: a shape cue for anyone who wants it.

`packages/core/test/theme.test.ts` keeps the contrast floors from regressing in CI.

## Typography

| Role | Face | Where | Why |
|---|---|---|---|
| Numeric | **IBM Plex Mono** 500, 11 px on axes | Axis ticks, crosshair readout, last-price tag, countdown, ingest ledger | The site's data face. Tabular figures mean a price ticking from 48,399.9 to 48,400.1 does not change label width: no layout jump |
| UI | **Inter** (system fallback stack) 600 | Badges, buttons, legends, chaos console controls | The site's body face |
| Editorial | **Baskerville** stack (`--tape-editorial-serif`) | Demo headline, section titles, the integrity tooltip's title line | The site's editorial voice. Never on axes or in dense data |

- **Font loading** (WS5 and WS9). IBM Plex Mono is self-hosted, copied from `tapeb-site/public/fonts` together with its SIL OFL 1.1 licence. The canvas host must await `document.fonts.load('500 11px "IBM Plex Mono"')` before its first measure, and re-measure once on `loadingdone`. Otherwise axis widths are computed for the fallback font and jump when Plex arrives.
- **Type scale.** Demo pages use the site's tokens: `--tape-type-display`, `--tape-type-section`, `--tape-type-lead`, `--tape-type-body` 16 px, `--tape-type-support` 14 px.

## Voice

The same as Tape B Cloud: plain words, honest states. Labels say **Live**, **Simulated**, **Stale · 12 s**, **Reconnecting**, **Gap · backfilling**, **Revised**. No hype on screen. The research and the ADRs carry the argument.

## Assets

- Icon: `tape-b-icon.png` from the first Bars build (`twelve-data-hackathon/src/client/public/`), copied by WS9.
- No third-party logos. "Data from Twelve Data" appears as plain text attribution next to the live badge.
