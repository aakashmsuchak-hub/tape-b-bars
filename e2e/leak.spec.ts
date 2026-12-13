import { expect, test } from "@playwright/test";

test("AC-CLEAN-01 & AC-CLEAN-02: 200x create/destroy + connectFeed leaves 0 leaked listeners, handles, canvases, rAFs, and <1 MB heap", async ({
  page,
}) => {
  await page.goto("/fonts/OFL.txt");
  await page.setContent("<!doctype html><html><body></body></html>");
  await page.addScriptTag({ url: "/lib/tape-b-bars.iife.js" });
  await page.waitForTimeout(100);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("HeapProfiler.enable");
  await cdp.send("Runtime.enable");

  async function countTargetListeners(expression: string): Promise<number> {
    const evalRes = await cdp.send("Runtime.evaluate", { expression });
    if (!evalRes.result.objectId) return 0;
    const { listeners } = await cdp.send("DOMDebugger.getEventListeners", {
      objectId: evalRes.result.objectId,
      depth: 1,
    });
    return listeners.length;
  }

  // Create isolated test container + warmup 5 cycles so JIT & one-time caches stabilize
  await page.evaluate(() => {
    const el = document.createElement("div");
    el.id = "leak-container";
    el.style.width = "480px";
    el.style.height = "300px";
    document.body.appendChild(el);
    (window as unknown as { __leakContainer: HTMLElement }).__leakContainer = el;
  });

  await page.evaluate(async () => {
    const TapeBBars = (window as unknown as { TapeBBars: any }).TapeBBars;
    const el = document.getElementById("leak-container")!;
    const t0 = 1797148800;
    const bars = Array.from({ length: 5000 }, (_, i) => ({
      t: t0 + i * 60,
      o: 94000 + (i % 50),
      h: 94060 + (i % 50),
      l: 93980 + (i % 50),
      c: 94020 + (i % 50),
      v: Number.NaN,
    }));
    for (let i = 0; i < 5; i++) {
      const c = TapeBBars.createChart(el);
      const k = c.setSeries({
        symbol: "BTC/USD",
        timeframe: "1m",
        priceFormat: { precision: 2, minMove: 0.01 },
        session: "24x7",
        hasVolume: false,
      });
      c.replaceHistory(k, bars);
      c.destroy();
    }
  });

  await cdp.send("HeapProfiler.collectGarbage");
  await page.waitForTimeout(100);

  const baseline = {
    windowListeners: await countTargetListeners("window"),
    docListeners: await countTargetListeners("document"),
    containerListeners: await countTargetListeners("window.__leakContainer"),
    pendingHandles: await page.evaluate(() => (window as any).TapeBBars.__testing.pendingHandles()),
    canvases: await page.evaluate(() => document.querySelectorAll("canvas").length),
    heapBytes: (await cdp.send("Runtime.getHeapUsage")).usedSize,
  };

  // Run 200x create -> setSeries -> replaceHistory(5000) -> pushTicks(100) -> connectFeed (mid-fetch/mid-retry/mid-pinch) -> hover -> resize -> destroy()
  const teardownChecks = await page.evaluate(async () => {
    const TapeBBars = (window as unknown as { TapeBBars: any }).TapeBBars;
    const el = document.getElementById("leak-container")!;
    const t0 = 1797148800;
    const bars = Array.from({ length: 5000 }, (_, i) => ({
      t: t0 + i * 60,
      o: 94000 + (i % 50),
      h: 94060 + (i % 50),
      l: 93980 + (i % 50),
      c: 94020 + (i % 50),
      v: Number.NaN,
    }));
    const ticks = Array.from({ length: 100 }, (_, i) => ({
      ts: (t0 + 5000 * 60 + i) * 1000,
      p: 94030 + (i % 10),
      seq: i + 1,
    }));

    const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const streamUrl = `${wsProto}//${window.location.host}/v1/stream`;
    const historyUrl = `${window.location.origin}/v1/history`;

    let midFetchAborted = 0;
    let closePreservedChart = false;

    for (let i = 0; i < 200; i++) {
      const c = TapeBBars.createChart(el);
      let conn: any = null;
      if (i % 20 === 0) {
        conn = TapeBBars.connectFeed(c, { streamUrl, historyUrl });
      }

      const k = c.setSeries({
        symbol: "BTC/USD",
        timeframe: "1m",
        priceFormat: { precision: 2, minMove: 0.01 },
        session: "24x7",
        hasVolume: false,
      });
      c.replaceHistory(k, bars);
      c.pushTicks(k, ticks);

      // Exercise hover, touch/pinch start, and resize before destroying mid-fetch/mid-pinch
      const host = el.querySelector(".tape-b-bars-host") as HTMLElement;
      if (host) {
        host.dispatchEvent(new PointerEvent("pointermove", { clientX: 160, clientY: 120, bubbles: true }));
        if (i % 10 === 0) {
          const tA = new Touch({ identifier: 1, target: host, clientX: 100, clientY: 120 });
          const tB = new Touch({ identifier: 2, target: host, clientX: 200, clientY: 120 });
          host.dispatchEvent(new TouchEvent("touchstart", { touches: [tA, tB], targetTouches: [tA, tB], changedTouches: [tA, tB], bubbles: true }));
        }
      }
      c.resize(400 + (i % 80), 260 + (i % 40));

      // AC-CLEAN-02: test connection.close() leaves chart usable on cycle 20
      if (i === 20 && conn) {
        conn.close();
        c.pushTicks(k, [{ ts: (t0 + 5001 * 60) * 1000, p: 94111, seq: 999 }]);
        const d = c.digest(k, t0, t0 + 5000 * 60);
        closePreservedChart = d !== null && d.bars > 0;
      }

      c.destroy();
      if (i % 20 === 0 && conn && conn.state === "closed") {
        midFetchAborted++;
      }

      if (i % 25 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    // Instrument rAF for 500ms after the last destroy
    let postDestroyRafs = 0;
    const origRaf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      postDestroyRafs++;
      return origRaf(cb);
    }) as typeof requestAnimationFrame;
    await new Promise((r) => setTimeout(r, 500));
    window.requestAnimationFrame = origRaf;

    return { midFetchAborted, closePreservedChart, postDestroyRafs };
  });

  await cdp.send("HeapProfiler.collectGarbage");
  await page.waitForTimeout(100);

  const after = {
    windowListeners: await countTargetListeners("window"),
    docListeners: await countTargetListeners("document"),
    containerListeners: await countTargetListeners("window.__leakContainer"),
    pendingHandles: await page.evaluate(() => (window as any).TapeBBars.__testing.pendingHandles()),
    canvases: await page.evaluate(() => document.querySelectorAll("canvas").length),
    heapBytes: (await cdp.send("Runtime.getHeapUsage")).usedSize,
  };

  const heapDeltaBytes = after.heapBytes - baseline.heapBytes;
  console.log(
    JSON.stringify({
      leakTest200x: {
        baseline,
        after,
        heapDeltaKB: Number((heapDeltaBytes / 1024).toFixed(1)),
        postDestroyRafs: teardownChecks.postDestroyRafs,
        midFetchAborted: teardownChecks.midFetchAborted,
        closePreservedChart: teardownChecks.closePreservedChart,
      },
    }),
  );

  expect(teardownChecks.midFetchAborted).toBe(10);
  expect(teardownChecks.closePreservedChart).toBe(true);
  expect(teardownChecks.postDestroyRafs).toBe(0);
  expect(after.windowListeners).toBe(baseline.windowListeners);
  expect(after.docListeners).toBe(baseline.docListeners);
  expect(after.containerListeners).toBe(baseline.containerListeners);
  expect(after.pendingHandles).toBe(0);
  expect(after.canvases).toBe(baseline.canvases);
  expect(heapDeltaBytes).toBeLessThan(1_048_576);
});
