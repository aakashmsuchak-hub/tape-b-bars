import { expect, type Page, test } from "@playwright/test";

/**
 * Count bright, unsaturated ("silver") pixels in the strip just left of the price axis. Only the cone's
 * edges and labels paint there: candles, price lines and Agent Lens marks are saturated blue or violet,
 * and the grid is far darker.
 */
async function silverPixelsNearAxis(page: Page): Promise<number> {
  return page.evaluate(() => {
    let total = 0;
    for (const c of Array.from(document.querySelectorAll("canvas"))) {
      const ctx = c.getContext("2d");
      if (!ctx || c.width === 0) continue;
      // Plot spans roughly the left 90% of the canvas; take the 75–88% band, full height minus the time axis.
      const x0 = Math.floor(c.width * 0.75), w = Math.floor(c.width * 0.13), h = Math.floor(c.height * 0.9);
      const d = ctx.getImageData(x0, 0, w, h).data;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i]!, g = d[i + 1]!, b = d[i + 2]!, a = d[i + 3]!;
        if (a > 200 && r > 120 && g > 120 && b > 120 && Math.max(r, g, b) - Math.min(r, g, b) < 28) total++;
      }
    }
    return total;
  });
}

/** ADR 0016: the Volatility popover turns the expected-move cone on, sets its horizon, and paints future slots. */
test("Volatility popover draws the expected-move cone into the live edge and changes its horizon", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto("/");
  await expect(page.locator("#price")).toHaveText(/^\$\d+,\d{3}\.\d{2}$/);
  await page.waitForTimeout(500);
  const off = await silverPixelsNearAxis(page);

  await page.click("#volatility-button");
  await page.click("#cone-toggle");
  await expect(page.locator("#cone-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#volatility-button")).toHaveAttribute("aria-pressed", "true");
  await page.click('#cone-horizon button[data-h="50"]');
  await expect(page.locator('#cone-horizon button[data-h="50"]')).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  const on = await silverPixelsNearAxis(page);
  expect(on).toBeGreaterThan(off + 40);

  await page.click("#volatility-button");
  await page.click("#cone-toggle");
  await expect(page.locator("#cone-toggle")).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  expect(await silverPixelsNearAxis(page)).toBeLessThan(on);
  expect(errors).toEqual([]);
});
