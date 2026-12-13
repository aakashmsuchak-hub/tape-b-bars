/**
 * Tape B Cloud brand tokens for Tape B Bars (ADR 0011, docs/brand.md).
 *
 * Source of truth for the palette and type roles is the Tape B Cloud site
 * (tapeb-site: src/styles/global.css, src/theme/theme.mjs,
 * src/styles/typography-system.css). Chart-specific colours are derived from
 * that palette and validated for contrast and colour-vision deficiency; see
 * docs/brand.md for the validator results. Do not edit a chart colour without
 * re-running the validation and updating that table.
 */
import type { Color, FontSpec } from "./displayList.js";

export interface ChartTheme {
  readonly id: "dark" | "light";
  /** Plot paper behind everything. */
  readonly background: Color;
  /** Slightly raised surface: axis gutters, tooltips, label pills. */
  readonly surface: Color;
  readonly grid: Color;
  /** Session dividers and the zero line in percent mode. */
  readonly gridStrong: Color;
  readonly axisLine: Color;
  readonly text: Color;
  readonly textMuted: Color;
  readonly textFaint: Color;
  readonly up: Color;
  readonly upWick: Color;
  readonly down: Color;
  readonly downWick: Color;
  readonly volumeUp: Color;
  readonly volumeDown: Color;
  readonly crosshair: Color;
  /** Brand accents: ruler, cone, selection, focus. */
  readonly accent: Color;
  readonly accentSecondary: Color;
  /** Integrity overlay. Always paired with a text label or icon, never colour alone. */
  readonly gapHatch: Color;
  readonly warning: Color;
  readonly revision: Color;
  /**
   * Expected-move cone (ADR 0016). A neutral silver mist, deliberately neither the up blue nor the down
   * violet, so the cone never reads as a directional call. 1σ and 2σ differ by fill depth, edge style
   * (solid vs dotted) and label. Edges meet 3:1 against the paper and the fills (theme.test.ts).
   */
  readonly cone: ConeTokens;
  readonly fonts: ThemeFonts;
}

export interface ConeTokens {
  /** 1σ band fill at the apex, fading to innerFillFar at the horizon. Drawn over the 2σ band. */
  readonly innerFill: Color;
  readonly innerFillFar: Color;
  readonly outerFill: Color;
  readonly outerFillFar: Color;
  /** Solid hairline on the 1σ edges. */
  readonly innerEdge: Color;
  /** Dotted hairline on the 2σ edges. */
  readonly outerEdge: Color;
  /** Band labels and the model caption. */
  readonly label: Color;
  /** Ring on the first completed close outside 2σ (pinned or ruler cones). */
  readonly breach: Color;
}

export interface ThemeFonts {
  /** Axis ticks, price and time labels, crosshair readout, last-price tag. Tabular figures stop width jitter. */
  readonly numeric: FontSpec;
  /** Badges, buttons, legend names. */
  readonly ui: FontSpec;
  /** Demo headings and the integrity tooltip's title line. Never used on axes. */
  readonly editorial: FontSpec;
}

/** Brand font stacks. Use the same proportional system face at every size. */
export const FONT_STACKS = {
  sans: 'Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  editorialSerif: "Baskerville, 'Palatino Linotype', 'Book Antiqua', Georgia, serif",
} as const;

const fonts: ThemeFonts = {
  numeric: { family: FONT_STACKS.sans, size: 12, weight: 500 },
  ui: { family: FONT_STACKS.sans, size: 12, weight: 600 },
  editorial: { family: FONT_STACKS.editorialSerif, size: 15, weight: 400 },
};

// Both brand violets require a deeper foreground than the Obsidian plot
// for small text on a filled price tag. See the contrast tests in theme.test.
export const DOWN_LABEL_INK = "#101624";

// One set of market colours per theme.
const obsidian = { up: "#21B7FF", down: "#9665EF" };
const paper = { up: "#1467A8", down: "#9B6FD6" };

function marketColors({ up, down }: typeof obsidian) {
  return {
    up,
    down,
    upWick: up,
    downWick: down,
    volumeUp: up,
    volumeDown: down,
    accent: up,
    accentSecondary: down,
  };
}

/** Tape B Cloud dark ("obsidian"): blue rises, violet falls. */
export const DARK_THEME: ChartTheme = {
  id: "dark",
  // Tape B Cloud Obsidian (tapeb-site --bg / --panel and --plot-paper).
  background: "#05060a",
  surface: "#0d1019",
  grid: "rgba(166,188,229,0.08)",
  gridStrong: "rgba(166,188,229,0.16)",
  axisLine: "rgba(33,183,255,0.28)",
  text: "#f5f7fb",
  textMuted: "#a6adbd",
  textFaint: "#6f778a",
  ...marketColors(obsidian),
  crosshair: "rgba(33,183,255,0.60)",
  gapHatch: "rgba(166,173,189,0.35)",
  warning: "#ff8a36",
  revision: "#dfb467",
  cone: {
    innerFill: "rgba(233,238,247,0.075)",
    innerFillFar: "rgba(233,238,247,0.02)",
    outerFill: "rgba(233,238,247,0.045)",
    outerFillFar: "rgba(233,238,247,0.012)",
    innerEdge: "rgba(233,238,247,0.62)",
    outerEdge: "rgba(233,238,247,0.42)",
    label: "rgba(233,238,247,0.72)",
    breach: "#ff8a36",
  },
  fonts,
};

/** Tape B Cloud light ("paper"). */
export const LIGHT_THEME: ChartTheme = {
  id: "light",
  background: "#FBFAF7",
  surface: "#FFFFFF",
  grid: "rgba(36,33,38,0.07)",
  gridStrong: "#d8ccba",
  axisLine: "#8c7e6e",
  text: "#242126",
  textMuted: "#625c55",
  textFaint: "#6c6258",
  ...marketColors(paper),
  crosshair: "rgba(20,103,168,0.60)",
  gapHatch: "rgba(98,92,85,0.40)",
  warning: "#a64730",
  revision: "#805c29",
  cone: {
    innerFill: "rgba(36,33,38,0.065)",
    innerFillFar: "rgba(36,33,38,0.018)",
    outerFill: "rgba(36,33,38,0.045)",
    outerFillFar: "rgba(36,33,38,0.012)",
    innerEdge: "rgba(36,33,38,0.70)",
    outerEdge: "rgba(36,33,38,0.50)",
    label: "rgba(36,33,38,0.78)",
    breach: "#a64730",
  },
  fonts,
};

export const THEMES = { dark: DARK_THEME, light: LIGHT_THEME } as const;
