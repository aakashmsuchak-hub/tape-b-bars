import { expect, test } from "@playwright/test";

/** One-shot tools: Measure hands control back to panning after one measurement, and its result stays
 *  on screen until the next press on the chart. */
test("Measure is one-shot: the result stays, the next drag pans and clears it", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto("/");
  await expect(page.locator("#price")).toHaveText(/^\$\d+,\d{3}\.\d{2}$/);
  const box = (await page.locator("#chart-container canvas").first().boundingBox())!;
  const y = box.y + box.height * 0.5;

  await page.click("#tab-inspector");
  await expect(page.locator("#tab-inspector")).toHaveAttribute("aria-pressed", "true");
  await page.mouse.move(box.x + box.width * 0.3, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, y, { steps: 8 });
  await page.mouse.up();

  // Back to panning, measurement still shown.
  await expect(page.locator("#tab-inspector")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#ruler-detail")).not.toBeEmpty();
  await expect(page.locator("#hint")).toContainText("Esc to clear");

  // The next drag pans the chart (not another measurement) and clears the result.
  await page.mouse.move(box.x + box.width * 0.5, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.75, y, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator("#ruler-detail")).toBeEmpty();
  await expect(page.locator("#tab-inspector")).toHaveAttribute("aria-pressed", "false");
  expect(errors).toEqual([]);
});

test.describe("touch with a tool selected", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("two fingers pinch-zoom even while Measure is selected, without leaving a measurement", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto("/");
    await expect(page.locator("#price")).toHaveText(/^\$\d+,\d{3}\.\d{2}$/);
    await page.click("#tab-inspector");
    await expect(page.locator("#tab-inspector")).toHaveAttribute("aria-pressed", "true");

    const box = (await page.locator("#chart-container canvas").first().boundingBox())!;
    const axis = { x: box.x, y: box.y + box.height - 24, width: box.width * 0.85, height: 24 };
    const before = await page.screenshot({ clip: axis });

    // Real browser touch input: pointer and touch events arrive in the browser's own order.
    const cdp = await page.context().newCDPSession(page);
    const cy = Math.round(box.y + box.height * 0.45);
    const cx = Math.round(box.x + box.width * 0.4);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: cx - 30, y: cy, id: 1 }] });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: cx - 30, y: cy, id: 1 }, { x: cx + 30, y: cy, id: 2 }],
    });
    for (let d = 40; d <= 110; d += 10) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: cx - d, y: cy, id: 1 }, { x: cx + d, y: cy, id: 2 }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(300);

    const after = await page.screenshot({ clip: axis });
    expect(after.equals(before)).toBe(false); // the time axis rescaled: the pinch zoomed
    await expect(page.locator("#ruler-detail")).toBeEmpty(); // no stray measurement from the first finger
    expect(errors).toEqual([]);
  });
});
