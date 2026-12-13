/**
 * Guards the brand theme's accessibility claims (docs/brand.md). The full
 * colour-vision check was run with an OKLab CVD validator when the colours
 * were chosen; this test keeps the contrast floor from regressing in CI.
 */
import { DOWN_LABEL_INK } from "../src/scene/theme.js";
import { describe, expect, it } from "vitest";
import { type ChartTheme, DARK_THEME, LIGHT_THEME } from "../src/index.js";

function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe.each([DARK_THEME, LIGHT_THEME])("$id theme", (t: ChartTheme) => {
  it("candle bodies and wicks reach 3:1 against the plot background (graphic marks)", () => {
    for (const c of [t.up, t.down, t.upWick, t.downWick]) {
      expect(contrast(c, t.background), c).toBeGreaterThanOrEqual(3);
    }
  });

  it("uses the candle colours for wicks, volume and study accents", () => {
    expect([t.upWick, t.volumeUp, t.accent]).toEqual([t.up, t.up, t.up]);
    expect([t.downWick, t.volumeDown, t.accentSecondary]).toEqual([t.down, t.down, t.down]);
  });

  it("uses readable text on both price tags", () => {
    expect(contrast(t.background, t.up)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(DOWN_LABEL_INK, t.down)).toBeGreaterThanOrEqual(4.5);
  });

  it("axis and readout text reaches 4.5:1 (body text)", () => {
    for (const c of [t.text, t.textMuted]) expect(contrast(c, t.background), c).toBeGreaterThanOrEqual(4.5);
  });

  it("warning ink reaches 3:1 (always paired with a text label)", () => {
    expect(contrast(t.warning, t.background)).toBeGreaterThanOrEqual(3);
  });

  it("uses the brand numeric face for axes", () => {
    expect(t.fonts.numeric.family).toBe(t.fonts.ui.family);
    expect(t.fonts.numeric.family).not.toMatch(/mono/i);
  });
});
