import { createLens } from "./lens.js";
import { movementFeedback } from "./feedback.js";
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
  type ChartOptions,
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
  "BTC/USD": {
    symbol: "BTC/USD",
    priceFormat: { precision: 2, minMove: 0.01, usd: true },
    session: "24x7",
    hasVolume: false,
  },
  "ETH/USD": {
    symbol: "ETH/USD",
    priceFormat: { precision: 2, minMove: 0.01, usd: true },
    session: "24x7",
    hasVolume: false,
  },
  AAPL: {
    symbol: "AAPL",
    priceFormat: { precision: 2, minMove: 0.01, usd: true },
    session: "us-equity",
    hasVolume: true,
  },
  "EUR/USD": {
    symbol: "EUR/USD",
    priceFormat: { precision: 5, minMove: 0.00001 },
    session: "24x5",
    hasVolume: false,
  },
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
  let integrityEnabled = false;
  let hollowUp = false;
  let currentSymbol = "BTC/USD";
  let currentTf = "1m";
  let activeKey: SeriesKey | null = null;
  let liveSessionStartSec = Math.floor(Date.now() / 1000);
  let chaosWasUsed = false;
  let lastPartition: { fromMs: number; toMs: number } | null = null;

  const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  const date = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
  const money = (n: number) =>
    currentMode === "live" && currentSymbol === "EUR/USD" ? n.toFixed(5) : usd.format(Number(n.toFixed(2)));
  const selection = () => (currentMode === "live" ? currentTf : "1m");
  type Line = NonNullable<ChartOptions["lines"]>[number];
  let lines: Line[] = [];
  const studies = { ma50: false, ma200: false };
  let tool: NonNullable<ChartOptions["tool"]> = "move";
  let panel: NonNullable<ChartOptions["panel"]> = "none";
  let bars = 0;
  let savedNotes = false;
  const stopFeedback = movementFeedback(container, $("sound"), $("haptic"));
  function guidance() {
    $("hint").textContent =
      tool === "move" && rulerDetail.textContent
        ? "Click the chart or press Esc to clear the measurement."
        : tool === "measure"
        ? "Drag between two candles to compare the move with recent volatility."
        : tool === "trend"
          ? "Drag between two points to draw a line."
          : selection().endsWith("s")
            ? "Built from recent ticks. An empty interval means no quote was recorded."
            : "Drag to move through time. Scroll or pinch to zoom.";
    const items = [];
    if (studies.ma50)
      items.push('<span class="short">MA 50' + (bars < 50 ? " · needs 50 candles" : "") + "</span>");
    if (studies.ma200)
      items.push('<span class="long">MA 200' + (bars < 200 ? " · needs 200 candles" : "") + "</span>");
    $("legend").innerHTML = items.join("");
  }
  function readout(v: Parameters<NonNullable<ChartOptions["onReadout"]>>[0]) {
    $("price").textContent = v ? money(v.price) : "—";
    const change = $("change-value");
    const caption = $("change-caption");
    bars = v?.bars ?? 0;
    if (v && v.bars >= 2 && v.previous !== 0) {
      const pct = 100 * (v.price / v.previous - 1);
      change.textContent = (pct >= 0 ? "+" : "") + pct.toFixed(2) + "%";
      change.dataset.tone = pct < 0 ? "down" : pct > 0 ? "up" : "flat";
      caption.textContent = "vs prior close";
    } else {
      change.textContent = "";
      delete change.dataset.tone;
      caption.textContent = v ? "" : "Waiting for prices…";
    }
    guidance();
  }
  function chooseTool(next: typeof tool) {
    tool = next;
    $("trend").setAttribute("aria-pressed", String(tool === "trend"));
    $("tab-inspector").setAttribute("aria-pressed", String(tool === "measure"));
    $("undo").hidden = !lines.length;
    rulerDetail.textContent = "";
    chart.setOptions({ tool, lines: [...lines, ...(lens.fixed() ?? [])] });
    guidance();
  }
  function resetDrawing() {
    lens.clear();
    lines = [];
    chooseTool("move");
    crosshairDetail.replaceChildren();
    $("analysis-text").hidden = false;
    goLiveBtn.hidden = true;
  }
  $("trend").onclick = () => chooseTool(tool === "trend" ? "move" : "trend");
  $("tab-inspector").onclick = () => chooseTool(tool === "measure" ? "move" : "measure");
  $("undo").onclick = () => {
    lines = lines.slice(0, -1);
    chooseTool("move");
  };
  // Volatility feature: σ ruler (Measure) + expected-move cone, one estimator (ADR 0016).
  const cone = { on: false, horizon: 20 };
  const applyCone = () => {
    $("cone-toggle").setAttribute("aria-pressed", String(cone.on));
    $("cone-toggle").textContent = cone.on ? "Hide expected range" : "Show expected range";
    $("volatility-button").setAttribute("aria-pressed", String(cone.on));
    for (const b of $("cone-horizon").querySelectorAll("button"))
      b.setAttribute("aria-pressed", String(Number(b.dataset.h) === cone.horizon));
    chart.setOptions({ cone: cone.on ? { horizon: cone.horizon } : false });
  };
  $("cone-toggle").onclick = () => {
    cone.on = !cone.on;
    applyCone();
  };
  for (const b of $("cone-horizon").querySelectorAll("button")) {
    b.onclick = () => {
      cone.horizon = Number(b.dataset.h);
      cone.on = true;
      applyCone();
    };
  }
  for (const id of ["ma50", "ma200"] as const) {
    $(id).onclick = () => {
      studies[id] = !studies[id];
      $(id).setAttribute("aria-pressed", String(studies[id]));
      chart.setOptions(studies);
      guidance();
    };
  }
  const help = {
    none: "Choose one study to compare with price.",
    volume: "Trading volume appears only when the source reports it.",
    macd: "The blue line compares the 12 and 26 candle averages. The violet line smooths that difference over nine candles.",
    rsi: "RSI compares gains with losses over 14 candles. The guides mark 30 and 70.",
    flow: "Chaikin money flow weights closes by volume over 20 candles. Positive values suggest buying pressure. It needs reported volume.",
  };
  for (const b of $("panels").querySelectorAll("button")) {
    b.onclick = () => {
      panel = b.dataset.panel as typeof panel;
      for (const other of $("panels").querySelectorAll("button"))
        other.setAttribute("aria-pressed", String(b === other));
      chart.setOptions({ panel });
      $("study-help").textContent = help[panel];
    };
  }
  $("agent").onsubmit = (e) => {
    e.preventDefault();
    const field = $("agent").querySelector("textarea")!;
    try {
      const data: unknown = JSON.parse(field.value);
      if (!Array.isArray(data) || data.length < 1 || data.length > 20) throw Error();
      const imported = data.map(({ t1, t2, p1, p2, label }) => {
        if (
          ![t1, t2].every((t) => Number.isSafeInteger(t) && t >= 0 && t < 4102444800) ||
          t2 <= t1 ||
          ![p1, p2].every((p) => Number.isFinite(p) && p > 0 && p < 1e10) ||
          (label !== undefined && typeof label !== "string")
        )
          throw Error();
        return { t1, t2, p1, p2, author: "agent" as const, label: "Agent · " + (label || "Line").slice(0, 32) };
      });
      lines = [...lines, ...imported].slice(-60);
      chooseTool("move");
      field.value = "";
      $("import-error").textContent = "";
      $("agent").hidePopover();
    } catch {
      $("import-error").textContent = "Check the prices and times. Use 1 to 20 lines with the earlier time first.";
    }
  };

  const lens = createLens(
    (opts) => {
      const fixed = lens.fixed();
      chart.setOptions({
        levels: true,
        levelKinds: fixed || !opts.levels ? [] : (opts.levelKinds ?? []),
        lines: [...lines, ...(fixed ?? [])],
      });
    },
    () => ({ symbol: symbolSelect.value, interval: selection() }),
    money,
  );

  const chart: ChartApi = createChart(container, {
    theme: currentTheme,
    candleStyle: "solid",
    wheel: "zoom",
    touchScroll: "vertical",
    // Larger candles than the library default on laptops and desktops; phones keep more history in view.
    barSpacing: window.innerWidth < 600 ? 10 : 14,
    integrityOverlay: false,
    panel,
    onReadout: readout,
    levels: true,
    onAnalysis: lens.analysis,
    onTrend(line) {
      lines = [...lines, line].slice(-60);
      chooseTool("move");
    },
    a11ySummary: true,
  });

  let feedConn: FeedConnection | null = null;
  let chaosCtrl: ChaosController | null = null;
  let replayCtrl: ReplayController | null = null;

  const isOfflineSim = new URLSearchParams(window.location.search).get("simOnly") === "1";

  function updateStatusBadges(st: StatusEvent): void {
    badgeTransport.dataset.tone = st.transport === "live" ? "live" : "warn";
    badgeTransport.textContent =
      currentMode === "replay"
        ? "Replay"
        : st.transport === "live"
          ? st.freshness === "fresh"
            ? "Live"
            : "Connected"
          : st.transport[0]!.toUpperCase() + st.transport.slice(1);
    badgeSource.textContent =
      currentMode === "replay"
        ? "Sample prices"
        : st.simulated
          ? "Simulated"
          : st.transport === "live"
            ? "Twelve Data"
            : "";
    badgeFreshness.textContent =
      currentMode === "replay"
        ? ""
        : st.freshness === "market-closed"
          ? "Market closed"
          : st.freshness === "fresh"
            ? ""
            : st.quoteAgeMs === null
              ? ""
              : "Price delayed";
    badgePending.hidden = !integrityEnabled || st.pendingRepairs === 0;
    badgePending.textContent = "Checking history";
  }
  chart.on("viewport", (v) => {
    lens.viewport(v.from, v.to, v.followLive);
    goLiveBtn.hidden = v.followLive;
  });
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
    crosshairDetail.replaceChildren();
    $("analysis-text").hidden = false;
    if (ev.time === null) return;
    $("analysis-text").hidden = true;
    const time = document.createElement("time");
    time.dateTime = new Date(ev.time * 1000).toISOString();
    time.textContent = date.format(ev.time * 1000);
    crosshairDetail.append(time);
    const b = ev.bar;
    if (!b) {
      crosshairDetail.append(ev.pending ? " · Checking history" : ev.gap ? " · No price reported" : "");
      return;
    }
    const direction = document.createElement("span");
    direction.className = "direction";
    direction.dataset.tone = b.c >= b.o ? "up" : "down";
    direction.textContent = b.c >= b.o ? "▲" : "▼";
    crosshairDetail.append(
      "   ", direction,
      "   Open " +
        money(b.o) +
        "   High " +
        money(b.h) +
        "   Low " +
        money(b.l) +
        "   Close " +
        money(b.c),
    );
    if (Number.isFinite(b.v)) crosshairDetail.append("   Volume " + b.v.toLocaleString("en-US"));
    if (ev.revision)
      crosshairDetail.append(
        " · Revised close from " + money(ev.revision.provisional.c) + " to " + money(ev.revision.final.c),
      );
  });
  // The chart clears a finished measurement on the next press or Escape; clear its summary with it.
  const clearRulerDetail = () => {
    if (tool === "move" && rulerDetail.textContent) {
      rulerDetail.textContent = "";
      guidance();
    }
  };
  container.addEventListener("pointerdown", clearRulerDetail);
  container.addEventListener("keydown", (e) => {
    if (e.key === "Escape") clearRulerDetail();
  });
  chart.on("measure", (m) => {
    // One-shot tool: back to panning; the finished measurement stays until the next click or Escape.
    if (tool === "measure") chooseTool("move");
    const change =
      (m.change >= 0 ? "Up " : "Down ") +
      money(Math.abs(m.change)) +
      " (" +
      m.changePct.toFixed(2) +
      "%) over " +
      m.bars +
      " intervals. ";
    const context =
      m.status === "ok"
        ? Math.abs(m.zScore).toFixed(2) + "σ · " + Math.abs(m.zScore).toFixed(1) + " times the typical move."
        : m.status === "insufficient-data"
          ? "Need 30 earlier returns to compare."
          : m.status === "zero-volatility"
            ? "Earlier prices were flat."
            : "Choose two different candles.";
    rulerDetail.textContent =
      (m.status === "same-slot" ? "" : change) +
      context +
      (m.gapSlots ? " Missing intervals · " + m.gapSlots : "");
    guidance();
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
    if (mode === "replay") savedNotes = integrityEnabled;
    integrityEnabled = mode === "replay" || savedNotes;
    toggleIntegrityBtn.setAttribute("aria-pressed", String(integrityEnabled));
    chart.setOptions({ integrityOverlay: integrityEnabled });
    resetDrawing();
    symbolSelect.value = mode === "replay" ? "BTC/USD" : currentSymbol;
    for (const b of tfGroup.querySelectorAll("button"))
      b.setAttribute("aria-pressed", String(b.dataset.tf === selection()));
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
          replayDigestBadge.textContent = `${detail}`;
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
          replayDigestBadge.textContent = `${detail}`;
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
        replayDigestBadge.textContent = `${detail}`;
        replayDigestBadge.dataset.tone = verdict === "repaired" ? "live" : verdict === "diverged" ? "warn" : "";
      },
    });
    replayCtrl.start(1500);
  });

  symbolSelect.addEventListener("change", () => {
    if (currentMode !== "live") return;
    currentSymbol = symbolSelect.value;
    resetDrawing();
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
    const seconds = tf.endsWith("s") || currentTf.endsWith("s");
    currentTf = tf;
    resetDrawing();
    for (const b of tfGroup.querySelectorAll("button")) {
      b.setAttribute("aria-pressed", String(b === btn));
    }
    activeKey = seconds ? chart.setSeries({ ...SYMBOLS[currentSymbol]!, timeframe: tf }) : chart.setTimeframe(tf);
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
    toggleThemeBtn.textContent = currentTheme === "dark" ? "Switch to Paper" : "Switch to Tape B Obsidian";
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
        priceFormat: { precision: 2, minMove: 0.01, usd: true },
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
    lens.reset();
    stopFeedback();
    chart.destroy();
  });
}

initDemo();
