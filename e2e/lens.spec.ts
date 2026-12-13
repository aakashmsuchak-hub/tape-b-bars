import { test, expect } from "@playwright/test";

test("scoped MCP selections draw a reviewed level only on the paired chart", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.locator("#price")).toHaveText(/^\$\d+,\d{3}\.\d{2}$/);
  await page.click("#levels");
  await expect(page.locator("#level-list")).toContainText("20-bar high");
  await page.click("#pair");
  const field = page.locator("#pair-code");
  await expect(field).toBeVisible();
  const pair = (await field.inputValue()).match(/code ([\w-]+)/)![1]!;
  const call = async (name: string, args: object) => {
    const response = await request.post("/mcp", {
      data: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } },
    });
    return response.json();
  };
  expect((await call("read_chart", { pair: "unpaired" })).error).toBeTruthy();
  const snap = JSON.parse((await call("read_chart", { pair })).result.content[0].text);
  expect(snap.symbol).toBe("BTC/USD");
  expect(snap.marks.some((m: { kind: string }) => m.kind === "high")).toBe(true);
  expect(snap.bars).toBeUndefined();
  expect((await call("mark_chart", { pair, kinds: ["unknown"], reason: "unsupported" })).error).toBeTruthy();
  const decision = { pair, kinds: ["high"], reason: "Inspect the last 20 candle high." };
  expect((await call("mark_chart", decision)).result).toBeDefined();
  expect((await call("mark_chart", decision)).error).toBeTruthy();
  await expect(page.locator("#paired")).toContainText(decision.reason);
  await expect(page.locator("#analysis-text")).toContainText(/^20-bar high \$/);
  await page.keyboard.press("Escape");
  await page.selectOption("#symbol-select", "ETH/USD");
  await expect(page.locator("#paired")).toHaveText("");
  await expect(page.locator("#levels")).toHaveText("Agent Lens");
});

test("seconds use ticks, drawing and studies work, and data warnings stay optional", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await expect(page.locator("#price")).toContainText(/^\$/);
  await page.click("#trend");
  const box = (await page.locator("#chart-container").boundingBox())!;
  await page.mouse.move(box.x + 100, box.y + 90);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 130);
  await page.mouse.up();
  await expect(page.locator("#undo")).toBeVisible();
  await page.click("#undo");
  await page.click("[popovertarget=studies]");
  await page.click("#ma50");
  await page.click("#ma200");
  for (const key of ["rsi", "macd", "volume", "flow"]) {
    await page.click('[data-panel="' + key + '"]');
    await expect(page.locator('[data-panel="' + key + '"]')).toHaveAttribute("aria-pressed", "true");
  }
  await page.keyboard.press("Escape");
  await expect(page.locator("#legend")).toContainText("MA 200");
  const history = page.waitForResponse((r) => r.url().includes("tf=1s"));
  await page.click('[data-tf="1s"]');
  const result = await (await history).json();
  expect(result.tf).toBe("1s");
  expect(result.exhausted).toBe(true);
  expect(result.bars.length).toBeLessThanOrEqual(181);
  await expect(page.locator("#price")).toContainText(/^\$/);
  expect(errors).toEqual([]);
});

test("a transient gateway error recovers without a new subscription or a wall of loading marks", async ({ page }) => {
  let calls = 0;
  await page.route("**/v1/history?**", async (route) => {
    if (++calls === 1) await route.fulfill({status:502,body:"upstream unavailable"});
    else await route.continue();
  });
  await page.goto("/");
  await expect(page.locator("#level-list")).toContainText("20-bar high");
  expect(calls).toBeGreaterThanOrEqual(2);
  await expect(page.locator("#badge-pending")).toBeHidden();
});
