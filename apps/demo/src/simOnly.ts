/**
 * Offline in-browser simulator fallback for static hosting when no relay is reachable.
 * Built exclusively on @tape-b-bars/canvas public API and visibly labelled Simulated.
 */
import {
  alignTime,
  type Bar,
  type ChartApi,
  type FeedConnection,
  parseTimeframe,
  type SeriesKey,
  type Unsubscribe,
} from "@tape-b-bars/canvas";

function synthHistory(sym: string, tfStr: string, fromSec: number, toSec: number): Bar[] {
  const tf = parseTimeframe(tfStr);
  const start = alignTime(fromSec, tf);
  const end = alignTime(toSec, tf);
  const base = sym.startsWith("ETH") ? 3420 : sym.startsWith("EUR") ? 1.084 : sym === "AAPL" ? 246.8 : 94250;
  const step = tf.unit === "h" ? tf.n * 3600 : tf.n * 60;
  const out: Bar[] = [];
  let price = base;
  for (let t = start, i = 0; t <= end && out.length < 500; t += step, i++) {
    const wave = Math.sin(i * 0.27) * base * 0.0008 + Math.cos(i * 0.13) * base * 0.0004;
    const o = price;
    const c = o + wave;
    const wick = Math.max(0.0002 * base, Math.abs(c - o) * 0.6);
    price = c;
    out.push({
      t,
      o: Number(o.toFixed(sym.startsWith("EUR") ? 5 : 2)),
      h: Number((Math.max(o, c) + wick).toFixed(sym.startsWith("EUR") ? 5 : 2)),
      l: Number((Math.min(o, c) - wick).toFixed(sym.startsWith("EUR") ? 5 : 2)),
      c: Number(c.toFixed(sym.startsWith("EUR") ? 5 : 2)),
      v: Number.isNaN(Number.NaN) ? Number.NaN : Number.NaN,
    });
  }
  return out;
}

export function startOfflineSimFeed(chart: ChartApi): FeedConnection {
  let activeKey: SeriesKey | null = null;
  let activeSym = "BTC/USD";
  let lastPrice = 94250;
  let closed = false;
  let seq = 1;
  let tickTimer: number | null = null;
  const unsubs: Unsubscribe[] = [];

  unsubs.push(
    chart.on("needData", (ev) => {
      if (closed) return;
      activeKey = ev.key;
      activeSym = ev.series.symbol;
      const bars = synthHistory(ev.series.symbol, ev.series.timeframe, ev.from, ev.to);
      if (bars.length > 0) {
        lastPrice = bars[bars.length - 1]!.c;
      }
      chart.mergeHistory(ev.key, {
        bars,
        asOf: Date.now(),
        coverage: { from: ev.from, to: ev.to },
        absentMeans: "unknown",
      });
    }),
  );

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (tickTimer !== null) {
      window.clearInterval(tickTimer);
      tickTimer = null;
    }
    for (const u of unsubs) u();
    unsubs.length = 0;
  };

  unsubs.push(chart.on("destroy", () => close()));

  chart.setTransportState("live");
  chart.setSourceStatus({ simulated: true, marketOpen: true });

  tickTimer = window.setInterval(() => {
    if (closed || activeKey === null) return;
    const jitter = (Math.random() - 0.5) * lastPrice * 0.0005;
    lastPrice = Number((lastPrice + jitter).toFixed(activeSym.startsWith("EUR") ? 5 : 2));
    chart.pushTicks(activeKey, [{ ts: Date.now(), p: lastPrice, seq: seq++ }]);
  }, 1000);

  return {
    get state() {
      return closed ? "closed" : "live";
    },
    close,
  };
}

if (typeof document !== "undefined") {
  const el = document.getElementById("chart-container");
  if (el && new URLSearchParams(window.location.search).get("simOnly") === "1") {
    import("@tape-b-bars/canvas").then(({ createChart }) => {
      const chart = createChart(el, { theme: "dark" });
      startOfflineSimFeed(chart);
      chart.setSeries({
        symbol: "BTC/USD",
        timeframe: "1m",
        priceFormat: { precision: 2, minMove: 0.01 },
        session: "24x7",
        hasVolume: false,
      });
    });
  }
}
