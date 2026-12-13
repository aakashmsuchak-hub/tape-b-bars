import { expect, test } from "@playwright/test";

test("Obsidian and Paper share exact colours between the interface and painted chart", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#change-value")).toContainText("%");
  for (const [theme, up, down, plot, surface] of [
    ["dark", "#21B7FF", "#9665EF", "#202936", "#263241"],
    ["light", "#1467A8", "#9B6FD6", "#FBFAF7", "#FFFFFF"],
  ] as const) {
    if (theme === "light") {
      await page.click('[popovertarget="options"]');
      await page.click("#toggle-theme");
      await page.keyboard.press("Escape");
    }
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect.poll(() => page.evaluate(() => {
      const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
      const hex = (color: string) => "#" + color.match(/\d+/g)!
        .map(n => Number(n).toString(16).padStart(2, "0")).join("").toUpperCase();
      const base = document.querySelector<HTMLCanvasElement>("#chart-container canvas")!;
      const { width, height } = base;
      const pixels = base.getContext("2d")!.getImageData(0, 0, width, height).data;
      const colors = new Set<number>();
      for (let i = 0; i < pixels.length; i += 4) {
        colors.add((pixels[i]! << 16) | (pixels[i + 1]! << 8) | pixels[i + 2]!);
      }
      const palette = [
        hex(style(".wordmark__b").color), style("html").getPropertyValue("--down").trim().toUpperCase(),
        hex(style("html").backgroundColor), hex(style("#options").backgroundColor),
      ];
      return palette.map(color => colors.has(parseInt(color.slice(1), 16)) ? color : "missing from chart");
    })).toEqual([up, down, plot, surface]);
  }
});
