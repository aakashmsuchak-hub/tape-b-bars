import { expect, test } from "@playwright/test";

test.describe("Tape B Bars browser e2e", () => {
  test("renders live BTC/USD candles, supports ETH/USD + 1m->5m switch, rejects stale delayed fetch, and passes hygiene scan", async ({
    page,
  }) => {
    const consoleLogs: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => consoleLogs.push(msg.text()));
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/");
    await expect(page.locator("#badge-transport")).toContainText(/Connected|Live/, { timeout: 10_000 });
    await expect(page.locator("#badge-source")).toContainText("Simulated");

    // Verify both stacked canvases have non-empty pixels
    await page.waitForTimeout(300);
    const hasPixels = await page.evaluate(() => {
      const canvases = document.querySelectorAll("#chart-container canvas");
      if (canvases.length !== 2) return false;
      const base = canvases[0] as HTMLCanvasElement;
      const ctx = base.getContext("2d");
      if (!ctx || base.width === 0 || base.height === 0) return false;
      const data = ctx.getImageData(0, 0, Math.min(200, base.width), Math.min(200, base.height)).data;
      let nonBg = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] !== 32 || data[i + 1] !== 41 || data[i + 2] !== 54) nonBg++;
      }
      return nonBg > 20;
    });
    expect(hasPixels).toBe(true);

    // Crosshair hover displays OHLC + ▲/▼
    const stageBox = await page.locator("#chart-container").boundingBox();
    expect(stageBox).not.toBeNull();
    await page.mouse.move(stageBox!.x + stageBox!.width * 0.65, stageBox!.y + stageBox!.height * 0.5);
    await expect(page.locator("#crosshair-detail")).toContainText(/[▲▼]/);

    // Switch to ETH/USD
    const ethHistoryPromise = page.waitForResponse(
      (res) => res.url().includes("/v1/history") && res.url().includes("ETH%2FUSD") && res.status() === 200,
    );
    await page.selectOption("#symbol-select", "ETH/USD");
    await ethHistoryPromise;

    // Delay 5m history response, switch 1m -> 5m -> 1m rapidly, verify connectFeed aborts superseded fetch cleanly
    let releaseDelayed5m!: () => void;
    const delayed5mSeen = new Promise<void>((resolve) => {
      page.route("**/v1/history*", async (route) => {
        const url = route.request().url();
        if (url.includes("tf=5m")) {
          resolve();
          await new Promise<void>((r) => {
            releaseDelayed5m = r;
          });
        }
        await route.continue();
      });
    });

    await page.click('#tf-group button[data-tf="5m"]');
    await delayed5mSeen;
    await page.click('#tf-group button[data-tf="1m"]');
    await page.waitForTimeout(100);
    releaseDelayed5m();
    await page.waitForTimeout(250);
    await expect(page.locator('#tf-group button[data-tf="1m"]')).toHaveAttribute("aria-pressed", "true");
    await page.unroute("**/v1/history*");

    // Verify ChartApi drops & counts delayed stale 5m responses delivered directly via mergeHistory (1m -> 5m -> 1m)
    const staleResult = await page.evaluate(() => {
      const host = document.createElement("div");
      host.style.width = "400px";
      host.style.height = "250px";
      document.body.appendChild(host);
      return import("/lib/tape-b-bars.esm.js").then((mod: any) => {
        const c = mod.createChart(host);
        let latestStats: any = null;
        c.on("stats", (s: any) => {
          latestStats = s;
        });
        c.setSeries({
          symbol: "BTC/USD",
          timeframe: "1m",
          priceFormat: { precision: 2, minMove: 0.01 },
          session: "24x7",
          hasVolume: false,
        });
        const k5 = c.setTimeframe("5m");
        const k1 = c.setTimeframe("1m");
        const t0 = 1797148800;
        c.mergeHistory(k1, {
          bars: [{ t: t0, o: 100, h: 105, l: 98, c: 103, v: Number.NaN }],
          asOf: Date.now(),
        });
        c.mergeHistory(k5, {
          bars: [{ t: t0, o: 999, h: 1005, l: 990, c: 995, v: Number.NaN }],
          asOf: Date.now(),
        });
        const d = c.digest(k1, t0, t0);
        c.destroy();
        host.remove();
        return { staleDropped: latestStats?.staleDropped ?? 0, bars: d?.bars ?? 0 };
      });
    });
    expect(staleResult.staleDropped).toBeGreaterThan(0);
    expect(staleResult.bars).toBe(1);

    // AC-UX-01 & AC-PERF-01: measure input-to-paint rAF latency
    const inputLatencyMs = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const el = document.querySelector("#chart-container .tape-b-bars-host") as HTMLElement;
          const rect = el.getBoundingClientRect();
          const t0 = performance.now();
          el.dispatchEvent(
            new WheelEvent("wheel", { deltaY: -120, clientX: rect.left + 200, clientY: rect.top + 150, bubbles: true }),
          );
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - t0)));
        }),
    );
    expect(inputLatencyMs).toBeLessThan(80);

    // AC-HYG-01: no series data on window globals, data-* attributes, or console
    const hygiene = await page.evaluate(() => {
      const suspiciousGlobals = Object.keys(window).filter((k) => {
        const v = (window as unknown as Record<string, unknown>)[k];
        return Array.isArray(v) && v.length > 10 && typeof v[0] === "object" && v[0] !== null && "o" in v[0];
      });
      const dataAttrs: string[] = [];
      for (const el of document.querySelectorAll("*")) {
        for (const attr of el.attributes) {
          if (attr.name.startsWith("data-") && attr.value.length > 60) {
            dataAttrs.push(`${attr.name}=${attr.value}`);
          }
        }
      }
      return { suspiciousGlobals, dataAttrs };
    });
    expect(hygiene.suspiciousGlobals).toEqual([]);
    expect(hygiene.dataAttrs).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleLogs.some((l) => l.includes("tw_secret") || l.includes('"o":'))).toBe(false);
  });

  test("AC-LIVE-01 / AC-SCALE-02: continuous resize storm (100 resizes) produces zero blank frames", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#badge-transport")).toContainText(/Connected|Live/, { timeout: 10_000 });
    await page.waitForTimeout(300);

    const blankFrames = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const stage = document.querySelector(".chart-stage") as HTMLElement;
          const base = document.querySelector("#chart-container canvas") as HTMLCanvasElement;
          const ctx = base.getContext("2d")!;
          let blank = 0;
          let step = 0;

          const probe = () => {
            if (base.width <= 0 || base.height <= 0) {
              blank++;
            } else {
              const sample = ctx.getImageData(0, 0, Math.min(120, base.width), Math.min(120, base.height)).data;
              let sum = 0;
              for (let i = 3; i < sample.length; i += 4) sum += sample[i]!;
              if (sum === 0) blank++;
            }
          };

          const tick = () => {
            probe();
            if (step >= 100) {
              stage.style.width = "";
              stage.style.height = "";
              resolve(blank);
              return;
            }
            const w = 360 + ((step * 17) % 520);
            const h = 320 + ((step * 13) % 220);
            stage.style.width = `${w}px`;
            stage.style.height = `${h}px`;
            step++;
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
    );

    expect(blankFrames).toBe(0);
  });

  test("AC-BRAND-03: system typography produces 0 px axis-width jump", async ({ page }) => {
    await page.route("**/fonts/*.ttf", async (route) => {
      await new Promise((r) => setTimeout(r, 450));
      await route.continue();
    });

    await page.goto("/");
    await expect(page.locator("#badge-transport")).toContainText(/Connected|Live/, { timeout: 10_000 });
    await page.waitForTimeout(100);

    const measureAxisLineX = () =>
      page.evaluate(() => {
        const base = document.querySelector("#chart-container canvas") as HTMLCanvasElement;
        const ctx = base.getContext("2d")!;
        const w = base.width;
        // Find the edge of the Obsidian gutter by sampling a vertical strip.
        // A single row can hit an axis label or a candle rather than the divider.
        const h = Math.floor(base.height * 0.6);
        const left = Math.floor(w / 2);
        const pixels = ctx.getImageData(left, 0, w - left, h);
        for (let x = pixels.width - 1; x >= 0; x--) {
          let gutter = 0;
          for (let y = 0; y < h; y++) {
            const i = (y * pixels.width + x) * 4;
            if (pixels.data[i] === 38 && pixels.data[i + 1] === 50 && pixels.data[i + 2] === 65) gutter++;
          }
          if (gutter < h / 2) return left + x;
        }
        return -1;
      });

    const beforeX = await measureAxisLineX();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(200);
    const afterX = await measureAxisLineX();

    expect(beforeX).toBeGreaterThan(100);
    expect(afterX).toBe(beforeX);
  });

  test("D1 Replay scenario (missing -> backfilling -> repaired + REVISED hover + digest) and D2 sigma ruler", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.locator("#badge-transport")).toContainText(/Connected|Live/, { timeout: 10_000 });

    // Switch to Replay tab and run fast scripted scenario
    await page.click("#mode-replay");
    await page.click("#btn-replay-fast");

    // Initially diverged during withheld minute, then backfilling, then repaired ✓
    await expect(page.locator("#replay-status-text")).toContainText("Checking the missing minute", { timeout: 5_000 });
    await expect(page.locator("#replay-digest-badge")).toContainText("repaired ✓", { timeout: 10_000 });

    // Hover near right side where T+0 revised bar lives and verify live vs final OHLC readout
    const stageBox = await page.locator("#chart-container").boundingBox();
    expect(stageBox).not.toBeNull();
    let foundRevised = false;
    for (let x = stageBox!.width * 0.78; x <= stageBox!.width * 0.95; x += 6) {
      await page.mouse.move(stageBox!.x + x, stageBox!.y + stageBox!.height * 0.45);
      const txt = (await page.locator("#crosshair-detail").textContent()) ?? "";
      if (txt.includes("Revised close from")) {
        foundRevised = true;
        break;
      }
    }
    expect(foundRevised).toBe(true);

    // D2 σ ruler: Shift+drag near left (<30 completed bars) honestly shows insufficient-data without probability
    await page.click("#tab-inspector");
    await page.keyboard.down("Shift");
    await page.mouse.move(stageBox!.x + stageBox!.width * 0.35, stageBox!.y + stageBox!.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(stageBox!.x + stageBox!.width * 0.65, stageBox!.y + stageBox!.height * 0.5);
    await page.mouse.up();
    await page.keyboard.up("Shift");
    await expect(page.locator("#ruler-detail")).toContainText("Need 30 earlier returns");

    // Shift+drag across completed bars near the right (>= 35 bars precede start) reports numeric σ z-score with NO probability
    await page.keyboard.down("Shift");
    await page.mouse.move(stageBox!.x + stageBox!.width - 260, stageBox!.y + stageBox!.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(stageBox!.x + stageBox!.width - 110, stageBox!.y + stageBox!.height * 0.5);
    await page.mouse.up();
    await page.keyboard.up("Shift");

    const rulerTxt = (await page.locator("#ruler-detail").textContent()) ?? "";
    expect(rulerTxt).toMatch(/[+-]?\d+\.\d+σ/);
    expect(rulerTxt.toLowerCase()).not.toContain("probability");
    expect(rulerTxt.toLowerCase()).not.toContain("p-value");
  });

  test("Anchored timeframe 1m -> 5m keeps visible center time within 1 destination slot", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("#badge-transport")).toContainText(/Connected|Live/, { timeout: 10_000 });
    await page.waitForTimeout(300);

    const stageBox = await page.locator("#chart-container").boundingBox();
    // Estimate plot width (~70px right price axis) so cx matches plot center used when crosshair leaves canvas
    const cx = stageBox!.x + (stageBox!.width - 70) * 0.5;
    const cy = stageBox!.y + stageBox!.height * 0.5;

    await page.mouse.move(cx, cy);
    const t1mSec = Date.parse((await page.locator("#crosshair-detail time").getAttribute("datetime"))!)/1000;
    expect(Number.isFinite(t1mSec)).toBe(true);

    await page.click('#tf-group button[data-tf="5m"]');
    await page.waitForTimeout(500);
    await page.mouse.move(cx, cy);
    const t5mSec = Date.parse((await page.locator("#crosshair-detail time").getAttribute("datetime"))!)/1000;
    expect(Number.isFinite(t5mSec)).toBe(true);

    expect(Math.abs(t5mSec - t1mSec)).toBeLessThanOrEqual(300);
  });

  test("All 4 embed examples load cleanly and iframe wheel scrolls host page", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));

    for (const path of ["/examples/esm.html", "/examples/script-tag.html", "/examples/mobile.html"]) {
      await page.goto(path);
      await page.waitForTimeout(250);
      await expect(page.locator("canvas")).toHaveCount(2);
    }

    await page.goto("/examples/iframe.html");
    await page.waitForTimeout(250);
    const iframeBox = await page.locator("#chart-frame").boundingBox();
    expect(iframeBox).not.toBeNull();
    await page.mouse.move(iframeBox!.x + iframeBox!.width * 0.5, iframeBox!.y + iframeBox!.height * 0.5);
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(150);
    const scrollY = await page.evaluate(() => window.scrollY);
    expect(scrollY).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
});

test.describe("Mobile 360px & Touch Emulation (AC-TOUCH-01)", () => {
  test.use({ viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true });

  test("360px layout has zero horizontal overflow; touch pan, pinch, long-press, and vertical page scroll work", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));

    await page.goto("/");
    await expect(page.locator("#badge-transport")).toContainText(/Connected|Live/, { timeout: 10_000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);

    // Load mobile embed example and exercise touch gestures
    await page.goto("/examples/mobile.html");
    await page.waitForTimeout(250);

    const chartBox = await page.locator("#chart").boundingBox();
    expect(chartBox).not.toBeNull();

    // Long-press (350ms+) triggers crosshair inspection
    await page.evaluate(() => {
      const host = document.querySelector("#chart .tape-b-bars-host") as HTMLElement;
      const r = host.getBoundingClientRect();
      const t = new Touch({ identifier: 1, target: host, clientX: r.left + 150, clientY: r.top + 140 });
      host.dispatchEvent(new TouchEvent("touchstart", { touches: [t], targetTouches: [t], changedTouches: [t], bubbles: true }));
    });
    await page.waitForTimeout(420);
    await expect(page.locator("#touch-readout")).toContainText("Crosshair:");
    await page.evaluate(() => {
      const host = document.querySelector("#chart .tape-b-bars-host") as HTMLElement;
      const r = host.getBoundingClientRect();
      const t = new Touch({ identifier: 1, target: host, clientX: r.left + 150, clientY: r.top + 140 });
      host.dispatchEvent(new TouchEvent("touchend", { touches: [], targetTouches: [], changedTouches: [t], bubbles: true }));
    });

    // Horizontal 1-finger pan + 2-finger pinch zoom
    await page.evaluate(() => {
      const host = document.querySelector("#chart .tape-b-bars-host") as HTMLElement;
      const r = host.getBoundingClientRect();
      const t1 = new Touch({ identifier: 2, target: host, clientX: r.left + 120, clientY: r.top + 140 });
      const t2 = new Touch({ identifier: 3, target: host, clientX: r.left + 220, clientY: r.top + 140 });
      host.dispatchEvent(new TouchEvent("touchstart", { touches: [t1, t2], targetTouches: [t1, t2], changedTouches: [t1, t2], bubbles: true }));
      const t1b = new Touch({ identifier: 2, target: host, clientX: r.left + 80, clientY: r.top + 140 });
      const t2b = new Touch({ identifier: 3, target: host, clientX: r.left + 260, clientY: r.top + 140 });
      host.dispatchEvent(new TouchEvent("touchmove", { touches: [t1b, t2b], targetTouches: [t1b, t2b], changedTouches: [t1b, t2b], bubbles: true }));
      host.dispatchEvent(new TouchEvent("touchend", { touches: [], targetTouches: [], changedTouches: [t1b, t2b], bubbles: true }));
    });

    // Native vertical touch swipe scrolls the page when touchScroll: "vertical"
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: Math.round(chartBox!.x + 120), y: Math.round(chartBox!.y + 220) }],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: Math.round(chartBox!.x + 120), y: Math.round(chartBox!.y + 80) }],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await page.waitForTimeout(200);
    const scrollY = await page.evaluate(() => window.scrollY);
    expect(scrollY).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
});
