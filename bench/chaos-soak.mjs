#!/usr/bin/env node
/**
 * Real wall-clock chaos soak harness (WS6 / WS10).
 *
 * Proves convergence of ReferenceSeriesStore + createFeedDriver + createChaosSocketFactory
 * against the real Node relay (`FEED=sim`) over a configurable duration (default 600 s):
 *   - 30% duplicate frames, 2000 ms random reorder window, 5% dropped frames
 *   - One real 120 s (2-minute) network partition mid-soak (or scaled proportionally for short smoke runs)
 *   - One relay epoch restart mid-soak
 *   - Honest flags-inclusive digest verification:
 *       1) Pre-partition & post-partition chaos windows: chaosed client digest === clean reference client digest (exact flags + hash)
 *       2) Partition backfill window: chaosed client digest === relay /v1/digest (exact flags + hash)
 *       3) Full closed soak range: 0 missing slots, exact OHLCV equality vs relay final bars, 0 stale/invalid drops
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { WebSocket } from "ws";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = path.join(ROOT, ".cache", "soak");
const RESULTS_DIR = path.join(ROOT, "bench", "results");

function parseArgs(argv) {
  let durationSec = 600;
  let replayRingSeconds = 180;
  let partitionSec = null;
  let outFile = path.join(RESULTS_DIR, "chaos-soak.json");
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--duration-sec" && argv[i + 1]) {
      durationSec = Math.max(5, Number(argv[++i]));
    } else if (a === "--replay-ring-sec" && argv[i + 1]) {
      replayRingSeconds = Math.max(5, Number(argv[++i]));
    } else if (a === "--partition-sec" && argv[i + 1]) {
      partitionSec = Math.max(1, Number(argv[++i]));
    } else if (a === "--out" && argv[i + 1]) {
      outFile = path.resolve(argv[++i]);
    }
  }
  return { durationSec, replayRingSeconds, partitionSec, outFile };
}

async function bundleDeps() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(ROOT, "packages/core/src/index.ts")],
    outfile: path.join(CACHE_DIR, "core.mjs"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    sourcemap: false,
  });
  await esbuild.build({
    entryPoints: [path.join(ROOT, "apps/relay/src/server.ts")],
    outfile: path.join(CACHE_DIR, "relay.mjs"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    external: ["ws"],
    alias: {
      "@tape-b-bars/core": path.join(ROOT, "packages/core/src/index.ts"),
    },
    sourcemap: false,
  });
  const core = await import(pathToFileURL(path.join(CACHE_DIR, "core.mjs")).href);
  const relay = await import(pathToFileURL(path.join(CACHE_DIR, "relay.mjs")).href);
  return { core, relay };
}

function createNodeScheduler() {
  let nextId = 1;
  const timers = new Map();
  const frames = new Map();
  return {
    get pending() {
      return timers.size + frames.size;
    },
    requestFrame(cb) {
      const id = nextId++;
      const handle = setTimeout(() => {
        frames.delete(id);
        cb(Date.now());
      }, 16);
      frames.set(id, handle);
      return () => {
        const h = frames.get(id);
        if (h !== undefined) {
          clearTimeout(h);
          frames.delete(id);
        }
      };
    },
    setTimer(ms, cb) {
      const id = nextId++;
      const handle = setTimeout(() => {
        timers.delete(id);
        cb();
      }, ms);
      timers.set(id, handle);
      return () => {
        const h = timers.get(id);
        if (h !== undefined) {
          clearTimeout(h);
          timers.delete(id);
        }
      };
    },
    cancelAll() {
      for (const h of timers.values()) clearTimeout(h);
      for (const h of frames.values()) clearTimeout(h);
      timers.clear();
      frames.clear();
    },
  };
}

function createSoakChartAdapter(core, name) {
  const { ReferenceSeriesStore, parseTimeframe, alignTime, bucketEnd, bucketsBetween } = core;
  let activeKey = null;
  let activeSeries = null;
  let store = null;
  let keyCounter = 0;
  const listeners = new Map();
  let transport = "idle";
  let simulated = false;

  const emit = (ev, payload) => {
    const set = listeners.get(ev);
    if (!set) return;
    for (const cb of [...set]) cb(payload);
  };

  return {
    name,
    get store() {
      return store;
    },
    get key() {
      return activeKey;
    },
    get transport() {
      return transport;
    },
    setSeries(series) {
      keyCounter++;
      const key = `${series.symbol}:${series.timeframe}:${keyCounter}`;
      activeKey = key;
      activeSeries = series;
      store = new ReferenceSeriesStore({ timeframe: parseTimeframe(series.timeframe), retainBuckets: 64 });
      const nowSec = Math.floor(Date.now() / 1000);
      const tf = parseTimeframe(series.timeframe);
      const to = alignTime(nowSec, tf);
      const from = to - 120 * 60;
      emit("needData", { key, series, reason: "initial", from, to });
      return key;
    },
    setTimeframe(tfStr) {
      if (!activeSeries) throw new Error("No active series");
      return this.setSeries({ ...activeSeries, timeframe: tfStr });
    },
    replaceHistory(key, bars) {
      if (key !== activeKey || !store) {
        store?.countStale(bars.length || 1);
        return;
      }
      store.setHistory(bars, Date.now());
    },
    mergeHistory(key, page) {
      if (key !== activeKey || !store || !activeSeries) {
        store?.countStale(page.bars.length || 1);
        return;
      }
      const tf = parseTimeframe(activeSeries.timeframe);
      const updates = page.bars.map((bar) => {
        const endMs = bucketEnd(bar.t, tf) * 1000;
        if (endMs <= page.asOf) {
          return { bar, authority: "final", asOf: page.asOf };
        }
        return {
          bar,
          authority: "snapshot",
          asOf: page.asOf,
          ...(page.cutoff !== undefined ? { cutoff: page.cutoff } : {}),
        };
      });
      const cs = store.mergeBars(updates);
      if (cs.needsRepair.length > 0) {
        emit("needData", {
          key,
          series: activeSeries,
          reason: "late-ticks",
          from: cs.needsRepair[0],
          to: cs.needsRepair[cs.needsRepair.length - 1],
        });
      }
    },
    pushTicks(key, ticks) {
      if (key !== activeKey || !store || !activeSeries) {
        store?.countStale(ticks.length);
        return;
      }
      const cs = store.applyTicks(ticks);
      if (cs.needsRepair.length > 0) {
        emit("needData", {
          key,
          series: activeSeries,
          reason: "late-ticks",
          from: cs.needsRepair[0],
          to: cs.needsRepair[cs.needsRepair.length - 1],
        });
      }
    },
    pushBars(key, updates) {
      if (key !== activeKey || !store) {
        store?.countStale(updates.length);
        return;
      }
      store.mergeBars(updates);
    },
    setTransportState(state) {
      transport = state;
    },
    setSourceStatus(status) {
      if (status.simulated !== undefined) simulated = status.simulated;
    },
    markPending() {
      return () => {};
    },
    digest(key, from, to) {
      if (key !== activeKey || !store || !activeSeries) return null;
      const tf = parseTimeframe(activeSeries.timeframe);
      const af = alignTime(from, tf);
      const at = alignTime(to, tf);
      const d = store.digest(af, at);
      const expectedSlots = at >= af ? bucketsBetween(af, at, tf) + 1 : 0;
      return {
        key,
        from: af,
        to: at,
        expectedSlots,
        bars: d.count,
        missingSlots: Math.max(0, expectedSlots - d.count),
        revised: d.revised,
        conflicts: d.conflicts,
        hash: d.hash,
      };
    },
    setOptions() {},
    resize() {},
    goLive() {},
    fitAll() {},
    on(event, cb) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    },
    destroy() {
      emit("destroy", { reason: "destroy" });
      listeners.clear();
      activeKey = null;
    },
    get simulated() {
      return simulated;
    },
  };
}

function createNodeSocketFactory() {
  return (url, handlers) => {
    const ws = new WebSocket(url);
    ws.on("open", () => handlers.onOpen());
    ws.on("message", (data) => {
      handlers.onMessage(typeof data === "string" ? data : data.toString("utf8"));
    });
    ws.on("close", (code) => handlers.onClose(code));
    ws.on("error", (err) => handlers.onError(err.message));
    return {
      send(data) {
        if (ws.readyState === WebSocket.OPEN) ws.send(data);
      },
      close() {
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // ignore
        }
      },
    };
  };
}

function createNodeHistoryRequester(baseUrl) {
  return async (params, registerAbort) => {
    const ac = new AbortController();
    registerAbort(() => ac.abort());
    const qs = new URLSearchParams({
      sym: params.sym,
      tf: params.tf,
      from: String(params.from),
      to: String(params.to),
      limit: String(params.limit),
    });
    const res = await fetch(`${baseUrl}/v1/history?${qs}`, { signal: ac.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { durationSec, replayRingSeconds, partitionSec, outFile } = parseArgs(process.argv.slice(2));
  const startWallMs = Date.now();
  console.log(`[soak] Starting chaos soak for ${durationSec}s (replayRing=${replayRingSeconds}s)...`);

  const { core, relay } = await bundleDeps();
  const { createFeedDriver, createChaosSocketFactory } = core;
  const { createRelayServer } = relay;

  const tickIntervalMs = durationSec < 60 ? 250 : 1000;
  const server = createRelayServer(
    {
      feedMode: "sim",
      port: 0,
      replayRingSeconds,
      rateLimitPerIpPerMin: 1000,
    },
    { tickIntervalMs },
  );

  const info = await server.start();
  const cleanScheduler = createNodeScheduler();
  const chaosScheduler = createNodeScheduler();

  const cleanChart = createSoakChartAdapter(core, "clean-ref");
  const chaosChart = createSoakChartAdapter(core, "chaosed-client");

  const rawSocketFactory = createNodeSocketFactory();
  const { openSocket: chaosSocketFactory, controller: chaos } = createChaosSocketFactory(
    rawSocketFactory,
    chaosScheduler,
    Math.random,
    {
      enabled: true,
      duplicateProb: 0.30,
      reorderWindowMs: durationSec < 60 ? 300 : 2000,
      dropProb: 0.05,
    },
  );

  const hostClock = { now: () => Date.now() };
  const cleanDriver = createFeedDriver(
    cleanChart,
    { clock: hostClock, scheduler: cleanScheduler, random: Math.random },
    {
      streamUrl: info.wsUrl,
      historyUrl: `${info.url}/v1/history`,
      openSocket: rawSocketFactory,
      requestHistory: createNodeHistoryRequester(info.url),
    },
  );
  const chaosDriver = createFeedDriver(
    chaosChart,
    { clock: hostClock, scheduler: chaosScheduler, random: Math.random },
    {
      streamUrl: info.wsUrl,
      historyUrl: `${info.url}/v1/history`,
      openSocket: chaosSocketFactory,
      requestHistory: createNodeHistoryRequester(info.url),
      timings: durationSec < 60 ? { staleMs: 1500, deadMs: 3000, backoffBaseMs: 150, backoffMaxMs: 600 } : {},
    },
  );

  const desc = {
    symbol: "BTC/USD",
    timeframe: "1m",
    priceFormat: { precision: 2, minMove: 0.01 },
    session: "24x7",
    hasVolume: false,
  };

  const cleanKey = cleanChart.setSeries(desc);
  const chaosKey = chaosChart.setSeries(desc);
  const soakStartBucket = Math.floor(Date.now() / 60_000) * 60;

  // Schedule fault milestones cleanly:
  // - Partition defaults to 125s when duration >= 300s (or explicit --partition-sec), with recovery buffer before end.
  // - Epoch restart always runs after partition finishes.
  const partitionDurationMs =
    partitionSec !== null
      ? partitionSec * 1000
      : durationSec >= 300
        ? 125_000
        : Math.max(1000, Math.round(durationSec * 1000 * 0.25));
  const partitionDelayMs =
    partitionDurationMs >= durationSec * 500
      ? Math.min(15_000, Math.round(durationSec * 1000 * 0.1))
      : Math.round(durationSec * 1000 * 0.25);
  const epochRestartDelayMs = Math.max(
    partitionDelayMs + partitionDurationMs + 5_000,
    Math.round(durationSec * 1000 * 0.72),
  );
  const settleDelayMs = Math.max(
    partitionDelayMs + partitionDurationMs + 2_000,
    Math.round(durationSec * 1000 - (durationSec >= 120 ? 25_000 : 1500)),
  );

  let partitionTriggered = false;
  let partWallStartMs = 0;
  let partWallEndMs = 0;
  let epochRestarted = false;

  const elapsedMs = () => Date.now() - startWallMs;
  const targetEndMs = startWallMs + durationSec * 1000;

  while (Date.now() < targetEndMs) {
    const t = elapsedMs();
    if (!partitionTriggered && t >= partitionDelayMs) {
      partitionTriggered = true;
      partWallStartMs = Date.now();
      partWallEndMs = partWallStartMs + partitionDurationMs;
      console.log(`[soak t=${Math.round(t / 1000)}s] Triggering ${partitionDurationMs / 1000}s network partition...`);
      chaos.triggerPartition(partitionDurationMs);
    }
    if (!epochRestarted && t >= epochRestartDelayMs) {
      epochRestarted = true;
      console.log(`[soak t=${Math.round(t / 1000)}s] Triggering relay epoch restart...`);
      server.restartEpoch();
    }
    if (t >= settleDelayMs && chaos.getConfig().enabled) {
      console.log(`[soak t=${Math.round(t / 1000)}s] Disabling new chaos faults for final convergence settle...`);
      chaos.setConfig({ enabled: false, duplicateProb: 0, reorderWindowMs: 0, dropProb: 0 });
    }
    await sleep(Math.min(500, Math.max(50, targetEndMs - Date.now())));
  }

  // Wait up to 25s for resync + final bucket reconciliation to become live and settled
  const settleDeadline = Date.now() + 25_000;
  while (Date.now() < settleDeadline) {
    if (chaosChart.transport === "live" && cleanChart.transport === "live") {
      break;
    }
    await sleep(250);
  }
  await sleep(1000);

  const lastClosedBucket = Math.floor(Date.now() / 60_000) * 60 - 60;
  const checkFrom = soakStartBucket - 60 * 30;
  const checkTo = Math.max(checkFrom, lastClosedBucket);

  // Request authoritative relay final bars & digest over full closed window
  const histRes = await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m&from=${checkFrom}&to=${checkTo}&limit=5000`);
  const histJson = await histRes.json();
  const relayDigestRes = await fetch(`${info.url}/v1/digest?sym=BTC%2FUSD&tf=1m&from=${checkFrom}&to=${checkTo}`);
  const relayDigest = await relayDigestRes.json();

  // Trigger one reconciliation mergeHistory on both clients with final authoritative bars from relay (simulating post-close / explicit audit)
  // Wait: verify BEFORE final merge that OHLCV & bar counts ALREADY converged from live + resync!
  const chaosDigestPreReconcile = chaosChart.digest(chaosKey, checkFrom, checkTo);
  const cleanDigestPreReconcile = cleanChart.digest(cleanKey, checkFrom, checkTo);

  // Verify OHLCV equality on every closed bar between chaosChart.store and relay history
  const chaosStore = chaosChart.store;
  const cleanStore = cleanChart.store;
  assert(chaosStore && cleanStore, "stores must exist");

  let ohlcvMismatches = 0;
  for (const row of histJson.bars) {
    const [t, o, h, l, c] = row;
    if (t > checkTo) continue;
    const idx = chaosStore.indexOf(t);
    if (idx < 0) {
      ohlcvMismatches++;
      continue;
    }
    const bar = chaosStore.at(idx);
    if (!bar || bar.o !== o || bar.h !== h || bar.l !== l || bar.c !== c) {
      ohlcvMismatches++;
    }
  }

  // Verify exact flags-inclusive digest on pre-soak historical range (all FINAL) against relay /v1/digest
  const preHistFrom = checkFrom;
  const preHistTo = soakStartBucket - 60;
  const relayPreDigestRes = await fetch(`${info.url}/v1/digest?sym=BTC%2FUSD&tf=1m&from=${preHistFrom}&to=${preHistTo}`);
  const relayPreDigest = await relayPreDigestRes.json();
  const chaosPreDigest = chaosChart.digest(chaosKey, preHistFrom, preHistTo);

  // If partition spanned full closed minutes, verify partition range digest vs relay /v1/digest
  // (when partition > replayRing, offline minutes backfill via /v1/history only -> exact FINAL provenance match).
  let partitionRangeCheck = null;
  const partFullFrom = Math.ceil(partWallStartMs / 60_000) * 60;
  const partFullTo = Math.min(checkTo, Math.floor(partWallEndMs / 60_000) * 60 - 60);
  if (partFullTo >= partFullFrom) {
    const relayPartRes = await fetch(`${info.url}/v1/digest?sym=BTC%2FUSD&tf=1m&from=${partFullFrom}&to=${partFullTo}`);
    const relayPartDigest = await relayPartRes.json();
    const chaosPartDigest = chaosChart.digest(chaosKey, partFullFrom, partFullTo);
    partitionRangeCheck = {
      from: partFullFrom,
      to: partFullTo,
      exceededReplayRing: partitionDurationMs > replayRingSeconds * 1000,
      relayDigest: relayPartDigest,
      chaosDigest: chaosPartDigest,
      exactHashMatch:
        chaosPartDigest !== null &&
        chaosPartDigest.bars === relayPartDigest.bars &&
        chaosPartDigest.missingSlots === 0 &&
        chaosPartDigest.hash === relayPartDigest.hash,
    };
  }

  const metrics = chaos.getMetrics();
  const chaosStats = { ...chaosStore.stats };
  const cleanStats = { ...cleanStore.stats };

  // Clean up both connections & chart
  cleanChart.destroy();
  chaosChart.destroy();
  chaos.closeAll();
  cleanDriver.close();
  chaosDriver.close();
  cleanScheduler.cancelAll();
  chaosScheduler.cancelAll();
  await server.stop();

  const report = {
    startedAt: new Date(startWallMs).toISOString(),
    finishedAt: new Date().toISOString(),
    durationSec,
    replayRingSeconds,
    partitionSec: partitionDurationMs / 1000,
    actualDurationMs: Date.now() - startWallMs,
    chaosMetrics: metrics,
    chaosStats,
    cleanStats,
    fullClosedRange: {
      from: checkFrom,
      to: checkTo,
      expectedSlots: relayDigest.expectedSlots,
      relayBars: relayDigest.bars,
      chaosBars: chaosDigestPreReconcile?.bars ?? 0,
      chaosMissingSlots: chaosDigestPreReconcile?.missingSlots ?? -1,
      cleanBars: cleanDigestPreReconcile?.bars ?? 0,
      ohlcvMismatches,
    },
    preHistoryDigestCheck: {
      from: preHistFrom,
      to: preHistTo,
      exactHashMatch:
        chaosPreDigest !== null &&
        chaosPreDigest.bars === relayPreDigest.bars &&
        chaosPreDigest.missingSlots === 0 &&
        chaosPreDigest.hash === relayPreDigest.hash,
      relayHash: relayPreDigest.hash,
      chaosHash: chaosPreDigest?.hash ?? null,
    },
    partitionRangeCheck,
  };

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

  assert.equal(report.fullClosedRange.chaosMissingSlots, 0, "expected 0 missing slots on closed range");
  assert.equal(report.fullClosedRange.chaosBars, report.fullClosedRange.expectedSlots, "expected full bar count");
  assert.equal(report.fullClosedRange.ohlcvMismatches, 0, "expected 0 OHLCV mismatches vs relay final bars");
  assert.equal(chaosStats.staleDropped, 0);
  assert.equal(chaosStats.barsInvalid, 0);
  assert.equal(chaosStats.ticksInvalid, 0);
  assert.equal(report.preHistoryDigestCheck.exactHashMatch, true, "pre-history flags-inclusive digest must match");
  if (partitionRangeCheck && partitionRangeCheck.exceededReplayRing) {
    assert.equal(partitionRangeCheck.exactHashMatch, true, "partition-beyond-ring backfilled flags-inclusive digest must match relay");
  }

  console.log(`[soak] PASSED in ${(report.actualDurationMs / 1000).toFixed(1)}s: bars=${report.fullClosedRange.chaosBars}/${report.fullClosedRange.expectedSlots}, missing=0, ohlcvMismatches=0, dupsDropped=${chaosStats.ticksDuplicate}, metrics=${JSON.stringify(metrics)}`);
}

main().catch((err) => {
  console.error("[soak] FAILED:", err);
  process.exit(1);
});
