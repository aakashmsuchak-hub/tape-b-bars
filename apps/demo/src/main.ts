/**
 * Tape B Bars Demo Application (WS9).
 *
 * Uses ONLY the public @tape-b-bars/canvas API (verified by check-demo-hygiene.mjs).
 * Keeps genuine Live data strictly separate from the deterministic Replay tab.
 */
import {
  __testing,
  alignTime,
  type Bar,
  type ChartApi,
  type ChartDigest,
  type ChaosController,
  connectChaosFeed,
  createChart,
  type FeedConnection,
  parseTimeframe,
  type SeriesDescriptor,
  type SeriesKey,
  type StatusEvent,
} from "@tape-b-bars/canvas";
import { runReplayScenario, type ReplayController } from "./replayScenario.js";
import { startOfflineSimFeed } from "./simOnly.js";

const SYMBOLS: Readonly<Record<string, Omit<SeriesDescriptor, "timeframe">>> = {
  "BTC/USD": { symbol: "BTC/USD", priceFormat: { precision: 2, minMove: 0.01 }, session: "24x7", hasVolume: false },
  "ETH/USD": { symbol: "ETH/USD", priceFormat: { precision: 2, minMove: 0.01 }, session: "24x7", hasVolume: false },
  AAPL: { symbol: "AAPL", priceFormat: { precision: 2, minMove: 0.01 }, session: "us-equity", hasVolume: true },
  "EUR/USD": { symbol: "EUR/USD", priceFormat: { precision: 5, minMove: 0.00001 }, session: "24x5", hasVolume: false },
};

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}

function stepSeconds(tfStr: string): number {
  const tf = parseTimeframe(tfStr);
  switch (tf.unit) {
    case "s":
      return tf.n;
    case "m":
      return tf.n * 60;
    case "h":
      return tf.n * 3600;
    case "d":
      return tf.n * 86400;
    case "w":
      return tf.n * 604800;
    case "M":
      return tf.n * 30 * 86400;
  }
}

function resolveRelayUrls(): { streamUrl: string; historyUrl: string } {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return {
    streamUrl: `${proto}//${window.location.host}/v1/stream`,
    historyUrl: `${window.location.origin}/v1/history`,
  };
}

function initDemo(): void {
  const container = $("chart-container");
  const modeLiveBtn = $("mode-live") as HTMLButtonElement;
  const modeReplayBtn = $("mode-replay") as HTMLButtonElement;
  const symbolSelect = $("symbol-select") as HTMLSelectElement;
  const tfGroup = $("tf-group");
  const toggleIntegrityBtn = $("toggle-integrity") as HTMLButtonElement;
  const toggleHollowBtn = $("toggle-hollow") as HTMLButtonElement;
  const toggleThemeBtn = $("toggle-theme") as HTMLButtonElement;
  const goLiveBtn = $("btn-go-live") as HTMLButtonElement;

  const badgeTransport = $("badge-transport");
  const badgeFreshness = $("badge-freshness");
  const badgeSource = $("badge-source");
  const badgePending = $("badge-pending");

  const replayBanner = $("replay-banner");
  const replayStatusText = $("replay-status-text");
  const replayDigestBadge = $("replay-digest-badge");
  const btnReplayRun = $("btn-replay-run") as HTMLButtonElement;
  const btnReplayFast = $("btn-replay-fast") as HTMLButtonElement;

  const dupSlider = $("chaos-dup") as HTMLInputElement;
  const reorderSlider = $("chaos-reorder") as HTMLInputElement;
  const dropSlider = $("chaos-drop") as HTMLInputElement;
  const dupVal = $("chaos-dup-val");
  const reorderVal = $("chaos-reorder-val");
  const dropVal = $("chaos-drop-val");
  const convergenceOut = $("convergence-output");
  const crosshairDetail = $("crosshair-detail");
  const rulerDetail = $("ruler-detail");
  const leakOut = $("leak-output");

  let currentMode: "live" | "replay" = "live";
  let currentTheme: "dark" | "light" = "dark";
  let integrityEnabled = true;
  let hollowUp = false;
  let currentSymbol = "BTC/USD";
  let currentTf = "1m";
  let activeKey: SeriesKey | null = null;
  let liveSessionStartSec = Math.floor(Date.now() / 1000);
  let chaosWasUsed = false;
  let lastPartition: { fromMs: number; toMs: number } | null = null;

  const chart: ChartApi = createChart(container, {
    theme: currentTheme,
    candleStyle: "solid",
    wheel: "zoom",
    touchScroll: "vertical",
    integrityOverlay: true,
    a11ySummary: true,
  });

  let feedConn: FeedConnection | null = null;
  let chaosCtrl: ChaosController | null = null;
  let replayCtrl: ReplayController | null = null;

  const isOfflineSim = new URLSearchParams(window.location.search).get("simOnly") === "1";

  function updateStatusBadges(st: StatusEvent): void {
    const transportTone =
      st.transport === "live"
        ? "live"
        : st.transport === "reconnecting" || st.transport === "stale"
          ? "warn"
          : "violet";
    badgeTransport.dataset.tone = transportTone;
    badgeTransport.innerHTML = `Transport: <strong>${st.transport}</strong>`;

    const ageTxt = st.quoteAgeMs !== null ? ` · ${Math.round(st.quoteAgeMs / 1000)}s` : "";
    const freshTone = st.freshness === "stale" ? "warn" : st.freshness === "fresh" ? "live" : "";
    badgeFreshness.dataset.tone = freshTone;
    badgeFreshness.innerHTML = `Quote: <strong>${st.freshness}${st.freshness === "stale" || st.freshness === "quiet" ? ageTxt : ""}</strong>`;

    if (st.simulated) {
      badgeSource.dataset.tone = "warn";
      badgeSource.innerHTML = isOfflineSim
        ? "Source: <strong>Simulated (Offline)</strong>"
        : "Source: <strong>Simulated</strong>";
    } else {
      badgeSource.dataset.tone = "live";
      badgeSource.innerHTML = "Source: <strong>Data from Twelve Data</strong>";
    }

    if (st.pendingRepairs > 0) {
      badgePending.hidden = false;
      badgePending.dataset.tone = "gold";
      badgePending.innerHTML = `Repairs: <strong>${st.pendingRepairs} backfilling</strong>`;
    } else {
      badgePending.hidden = true;
    }
  }

  chart.on("status", updateStatusBadges);

  chart.on("stats", (stats) => {
    $("stat-ticksApplied").textContent = String(stats.ticksApplied);
    $("stat-ticksDuplicate").textContent = String(stats.ticksDuplicate);
    $("stat-ticksIgnoredFinal").textContent = String(stats.ticksIgnoredFinal);
    $("stat-ticksLateDropped").textContent = String(stats.ticksLateDropped);
    $("stat-barsApplied").textContent = String(stats.barsApplied);
    $("stat-staleDropped").textContent = String(stats.staleDropped);
    $("stat-invalidTotal").textContent = String(stats.ticksInvalid + stats.barsInvalid);
  });

  chart.on("crosshair", (ev) => {
    if (ev.time === null) {
      crosshairDetail.textContent = "Pointer outside plot.";
      return;
    }
    const iso = new Date(ev.time * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
    if (ev.gap !== null) {
      crosshairDetail.textContent = `${iso} · GAP: ${ev.gap.kind}${ev.pending ? " (backfill in flight)" : ""}`;
      return;
    }
    if (ev.bar !== null) {
      const b = ev.bar;
      const diff = b.c - b.o;
      const arrow = diff >= 0 ? "▲" : "▼";
      const pct = b.o !== 0 ? ((diff / b.o) * 100).toFixed(2) : "0.00";
      let revNote = "";
      if (ev.revision !== null) {
        const p = ev.revision.provisional;
        const f = ev.revision.final;
        revNote = ` | REVISED: live O=${p.o} H=${p.h} L=${p.l} C=${p.c} vs final O=${f.o} H=${f.h} L=${f.l} C=${f.c}`;
      }
      crosshairDetail.textContent = `${iso} · ${arrow} ${pct}% · O=${b.o} H=${b.h} L=${b.l} C=${b.c}${revNote}`;
      return;
    }
    crosshairDetail.textContent = `${iso} · empty slot`;
  });

  chart.on("measure", (m) => {
    if (m.status === "ok") {
      const sign = m.change >= 0 ? "+" : "";
      const gaps = m.gapSlots > 0 ? ` · ${m.gapSlots} gaps` : "";
      rulerDetail.textContent = `${sign}${m.changePct.toFixed(2)}% (${sign}${m.change.toFixed(2)}) · ${m.bars} bars${gaps} · ${m.zScore.toFixed(2)}σ (EWMA σ/bar=${(m.sigmaPerBar * 100).toFixed(3)}%)`;
    } else {
      rulerDetail.textContent = `Status: ${m.status} (${m.bars} slots, ${m.gapSlots} gaps) — z-score withheld honestly`;
    }
  });

  function startLiveFeed(): void {
    stopFeeds();
    liveSessionStartSec = Math.floor(Date.now() / 1000);
    lastPartition = null;
    chaosWasUsed = false;

    if (isOfflineSim) {
      feedConn = startOfflineSimFeed(chart);
    } else {
      const urls = resolveRelayUrls();
      const conn = connectChaosFeed(chart, urls, {
        enabled: false,
        duplicateProb: 0,
        reorderWindowMs: 0,
        dropProb: 0,
      });
      feedConn = conn;
      chaosCtrl = conn.chaos;
    }

    const baseDesc = SYMBOLS[currentSymbol] ?? SYMBOLS["BTC/USD"]!;
    activeKey = chart.setSeries({ ...baseDesc, timeframe: currentTf });
  }

  function stopFeeds(): void {
    if (replayCtrl !== null) {
      replayCtrl.stop();
      replayCtrl = null;
    }
    if (feedConn !== null) {
      feedConn.close();
      feedConn = null;
    }
    chaosCtrl = null;
  }

  function setMode(mode: "live" | "replay"): void {
    if (currentMode === mode) return;
    currentMode = mode;
    modeLiveBtn.setAttribute("aria-pressed", String(mode === "live"));
    modeReplayBtn.setAttribute("aria-pressed", String(mode === "replay"));
    replayBanner.hidden = mode !== "replay";
    symbolSelect.disabled = mode === "replay";
    for (const btn of tfGroup.querySelectorAll("button")) {
      (btn as HTMLButtonElement).disabled = mode === "replay";
    }

    if (mode === "live") {
      startLiveFeed();
    } else {
      stopFeeds();
      replayCtrl = runReplayScenario(chart, {
        onPhase: (text) => {
          replayStatusText.textContent = text;
        },
        onDigest: (verdict, detail) => {
          replayDigestBadge.textContent = `Digest: ${detail}`;
          replayDigestBadge.dataset.tone = verdict === "repaired" ? "live" : verdict === "diverged" ? "warn" : "";
        },
      });
      replayCtrl.start(8000);
    }
  }

  modeLiveBtn.addEventListener("click", () => setMode("live"));
  modeReplayBtn.addEventListener("click", () => setMode("replay"));

  btnReplayRun.addEventListener("click", () => {
    if (currentMode !== "replay") setMode("replay");
    else {
      replayCtrl?.stop();
      replayCtrl = runReplayScenario(chart, {
        onPhase: (text) => {
          replayStatusText.textContent = text;
        },
        onDigest: (verdict, detail) => {
          replayDigestBadge.textContent = `Digest: ${detail}`;
          replayDigestBadge.dataset.tone = verdict === "repaired" ? "live" : verdict === "diverged" ? "warn" : "";
        },
      });
      replayCtrl.start(8000);
    }
  });

  btnReplayFast.addEventListener("click", () => {
    if (currentMode !== "replay") setMode("replay");
    replayCtrl?.stop();
    replayCtrl = runReplayScenario(chart, {
      onPhase: (text) => {
        replayStatusText.textContent = text;
      },
      onDigest: (verdict, detail) => {
        replayDigestBadge.textContent = `Digest: ${detail}`;
        replayDigestBadge.dataset.tone = verdict === "repaired" ? "live" : verdict === "diverged" ? "warn" : "";
      },
    });
    replayCtrl.start(1500);
  });

  symbolSelect.addEventListener("change", () => {
    if (currentMode !== "live") return;
    currentSymbol = symbolSelect.value;
    const baseDesc = SYMBOLS[currentSymbol] ?? SYMBOLS["BTC/USD"]!;
    liveSessionStartSec = Math.floor(Date.now() / 1000);
    lastPartition = null;
    activeKey = chart.setSeries({ ...baseDesc, timeframe: currentTf });
  });

  tfGroup.addEventListener("click", (e) => {
    if (currentMode !== "live") return;
    const btn = (e.target as HTMLElement).closest("button[data-tf]") as HTMLButtonElement | null;
    if (!btn || !btn.dataset.tf) return;
    const tf = btn.dataset.tf;
    if (tf === currentTf) return;
    currentTf = tf;
    for (const b of tfGroup.querySelectorAll("button")) {
      b.setAttribute("aria-pressed", String(b === btn));
    }
    activeKey = chart.setTimeframe(tf);
  });

  toggleIntegrityBtn.addEventListener("click", () => {
    integrityEnabled = !integrityEnabled;
    toggleIntegrityBtn.classList.toggle("active", integrityEnabled);
    toggleIntegrityBtn.setAttribute("aria-pressed", String(integrityEnabled));
    chart.setOptions({ integrityOverlay: integrityEnabled });
  });

  toggleHollowBtn.addEventListener("click", () => {
    hollowUp = !hollowUp;
    toggleHollowBtn.classList.toggle("active", hollowUp);
    toggleHollowBtn.setAttribute("aria-pressed", String(hollowUp));
    chart.setOptions({ candleStyle: hollowUp ? "hollow-up" : "solid" });
  });

  toggleThemeBtn.addEventListener("click", () => {
    currentTheme = currentTheme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = currentTheme;
    toggleThemeBtn.textContent = currentTheme === "dark" ? "Light" : "Dark";
    chart.setOptions({ theme: currentTheme });
  });

  goLiveBtn.addEventListener("click", () => chart.goLive());

  // Dock tab switching
  const dockTabs = Array.from(document.querySelectorAll(".dock-tabs button[role='tab']")) as HTMLButtonElement[];
  for (const tab of dockTabs) {
    tab.addEventListener("click", () => {
      const targetId = tab.getAttribute("aria-controls");
      for (const other of dockTabs) {
        const selected = other === tab;
        other.setAttribute("aria-selected", String(selected));
        const panelId = other.getAttribute("aria-controls");
        if (panelId) {
          $(panelId).hidden = panelId !== targetId;
        }
      }
    });
  }

  // Chaos controls
  function syncChaosFromSliders(): void {
    const dup = Number(dupSlider.value) / 100;
    const reorder = Number(reorderSlider.value);
    const drop = Number(dropSlider.value) / 100;
    dupVal.textContent = `${dupSlider.value}%`;
    reorderVal.textContent = `${reorder} ms`;
    dropVal.textContent = `${dropSlider.value}%`;
    const enabled = dup > 0 || reorder > 0 || drop > 0;
    if (enabled) chaosWasUsed = true;
    chaosCtrl?.setConfig({ enabled, duplicateProb: dup, reorderWindowMs: reorder, dropProb: drop });
  }

  dupSlider.addEventListener("input", syncChaosFromSliders);
  reorderSlider.addEventListener("input", syncChaosFromSliders);
  dropSlider.addEventListener("input", syncChaosFromSliders);

  $("btn-chaos-preset").addEventListener("click", () => {
    dupSlider.value = "30";
    reorderSlider.value = "2000";
    dropSlider.value = "5";
    syncChaosFromSliders();
  });

  $("btn-partition-20").addEventListener("click", () => {
    chaosWasUsed = true;
    const now = Date.now();
    lastPartition = { fromMs: now, toMs: now + 20_000 };
    chaosCtrl?.triggerPartition(20_000);
  });

  $("btn-partition-120").addEventListener("click", () => {
    chaosWasUsed = true;
    const now = Date.now();
    lastPartition = { fromMs: now, toMs: now + 120_000 };
    chaosCtrl?.triggerPartition(120_000);
  });

  $("btn-epoch-restart").addEventListener("click", () => {
    chaosWasUsed = true;
    chaosCtrl?.injectEpochRestart();
  });

  $("btn-chaos-reset").addEventListener("click", () => {
    dupSlider.value = "0";
    reorderSlider.value = "0";
    dropSlider.value = "0";
    syncChaosFromSliders();
  });

  // Honest convergence check against relay /v1/digest
  $("btn-check-convergence").addEventListener("click", async () => {
    if (currentMode !== "live" || activeKey === null || isOfflineSim) {
      convergenceOut.dataset.verdict = "unverified";
      convergenceOut.textContent = "unverified: switch to Live mode connected to relay to compare relay digest";
      return;
    }

    const tf = parseTimeframe(currentTf);
    const step = stepSeconds(currentTf);
    const nowSec = Math.floor(Date.now() / 1000);
    const lastClosed = alignTime(nowSec, tf) - step;

    let from = alignTime(liveSessionStartSec, tf) - 20 * step;
    let to = alignTime(liveSessionStartSec, tf) - step;
    let usedPartitionWindow = false;

    if (lastPartition !== null && Date.now() >= lastPartition.toMs) {
      const pFrom = Math.ceil(lastPartition.fromMs / (step * 1000)) * step;
      const pTo = Math.min(lastClosed, Math.floor(lastPartition.toMs / (step * 1000)) * step - step);
      if (pTo >= pFrom) {
        from = pFrom;
        to = pTo;
        usedPartitionWindow = true;
      }
    }

    const clientDigest: ChartDigest | null = chart.digest(activeKey, from, to);
    if (!clientDigest || clientDigest.bars === 0) {
      convergenceOut.dataset.verdict = "unverified";
      convergenceOut.textContent = "unverified: empty or unavailable closed range";
      return;
    }

    try {
      const qs = new URLSearchParams({
        sym: currentSymbol,
        tf: currentTf,
        from: String(from),
        to: String(to),
      });
      const res = await fetch(`/v1/digest?${qs}`);
      if (!res.ok) {
        convergenceOut.dataset.verdict = "unverified";
        convergenceOut.textContent = `unverified: relay HTTP ${res.status}`;
        return;
      }
      const relayDigest = (await res.json()) as {
        expectedSlots: number;
        bars: number;
        missingSlots: number;
        revised: number;
        conflicts: number;
        hash: string;
      };

      const match =
        clientDigest.bars === relayDigest.bars &&
        clientDigest.expectedSlots === relayDigest.expectedSlots &&
        clientDigest.missingSlots === 0 &&
        relayDigest.missingSlots === 0 &&
        clientDigest.revised === relayDigest.revised &&
        clientDigest.conflicts === relayDigest.conflicts &&
        clientDigest.hash === relayDigest.hash;

      if (match) {
        const verdict = usedPartitionWindow || clientDigest.revised > 0 ? "repaired" : "unchanged";
        convergenceOut.dataset.verdict = verdict;
        convergenceOut.textContent = `${verdict === "repaired" ? "repaired ✓" : "unchanged"} (${clientDigest.bars}/${clientDigest.expectedSlots} bars, missing=0, rev=${clientDigest.revised}, hash ${clientDigest.hash})`;
      } else {
        convergenceOut.dataset.verdict = "diverged";
        convergenceOut.textContent = `diverged ✗ (client ${clientDigest.bars}/${clientDigest.expectedSlots} miss=${clientDigest.missingSlots} hash=${clientDigest.hash} vs relay ${relayDigest.bars}/${relayDigest.expectedSlots} miss=${relayDigest.missingSlots} hash=${relayDigest.hash})`;
      }
    } catch (err) {
      convergenceOut.dataset.verdict = "unverified";
      convergenceOut.textContent = `unverified: ${err instanceof Error ? err.message : "network error"}`;
    }
  });

  // Leak meter (100x / 200x mount & destroy)
  async function runLeakCheck(cycles: number): Promise<void> {
    const scratch = document.createElement("div");
    scratch.style.position = "fixed";
    scratch.style.left = "-9999px";
    scratch.style.width = "360px";
    scratch.style.height = "240px";
    document.body.appendChild(scratch);

    const baseCanvases = document.querySelectorAll("canvas").length;
    const baseHandles = __testing.pendingHandles();
    const perfMem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    const baseHeap = perfMem ? perfMem.usedJSHeapSize : null;

    const sampleBars: Bar[] = [];
    const t0 = 1797148800;
    for (let i = 0; i < 200; i++) {
      const t = t0 + i * 60;
      sampleBars.push({ t, o: 94000 + i, h: 94010 + i, l: 93990 + i, c: 94005 + i, v: Number.NaN });
    }

    for (let i = 1; i <= cycles; i++) {
      const c = createChart(scratch, { theme: currentTheme });
      const k = c.setSeries({
        symbol: "BTC/USD",
        timeframe: "1m",
        priceFormat: { precision: 2, minMove: 0.01 },
        session: "24x7",
        hasVolume: false,
      });
      c.replaceHistory(k, sampleBars);
      c.pushTicks(k, [{ ts: (t0 + 200 * 60 + 5) * 1000, p: 94210, seq: 1 }]);
      c.resize(400, 260);
      c.destroy();

      if (i % 25 === 0 || i === cycles) {
        leakOut.textContent = `Running ${i}/${cycles} cycles...`;
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    scratch.remove();
    const endCanvases = document.querySelectorAll("canvas").length;
    const endHandles = __testing.pendingHandles();
    const endHeap = perfMem ? perfMem.usedJSHeapSize : null;
    const heapDelta =
      baseHeap !== null && endHeap !== null
        ? ` · heap delta ${((endHeap - baseHeap) / 1048576).toFixed(2)} MB`
        : "";

    const clean = endCanvases === baseCanvases && endHandles === baseHandles;
    leakOut.dataset.verdict = clean ? "repaired" : "diverged";
    leakOut.textContent = `${cycles}× complete: canvases delta=${endCanvases - baseCanvases}, pendingHandles=${endHandles} (baseline ${baseHandles})${heapDelta}`;
  }

  $("btn-leak-100").addEventListener("click", () => void runLeakCheck(100));
  $("btn-leak-200").addEventListener("click", () => void runLeakCheck(200));

  startLiveFeed();

  window.addEventListener("beforeunload", () => {
    stopFeeds();
    chart.destroy();
  });
}

initDemo();
