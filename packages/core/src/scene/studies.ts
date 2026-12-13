import { forStore } from "../analytics/studies.js";
import type { SceneBuildInput } from "./builder.js";
import type { Primitive } from "./displayList.js";
import type { Bar } from "../types.js";
import { formatPrice } from "../scale/priceScale.js";

export function drawStudies(out: Primitive[], input: SceneBuildInput, bars: Bar[]) {
  const {
    analysis: a,
    store,
    theme: t,
    calendar: cal,
    timeScale: ts,
    priceScale: ps,
    layout: { plot, volumePane: p },
  } = input;
  if (!a || !bars.length) return;
  const start = store.indexOf(bars[0]!.t);
  const x = (time: number) => ts.slotToX(cal.slotAtOrAfter(time));
  const y = (v: number) => ps.priceToY(v);
  function label(text: string, px: number, py: number, fill = t.textMuted) {
    out.push({
      op: "text",
      text,
      x: px,
      y: py,
      font: t.fonts.ui,
      fill,
      align: "left",
      baseline: "middle",
      background: t.surface,
    });
  }
  function line(x1: number, y1: number, x2: number, y2: number, stroke: string, width = 1, dash: number[] = []) {
    out.push({ op: "line", x1, y1, x2, y2, stroke, width, dash });
  }
  function curve(series: number[], map: (v: number) => number, color: string) {
    let prev = NaN,
      px = 0;
    bars.forEach((b, i) => {
      const v = series[start + i]!,
        cx = x(b.t);
      if (Number.isFinite(v) && Number.isFinite(prev) && cx - px < ts.barSpacing * 1.5)
        line(px, map(prev), cx, map(v), color, 1.6);
      prev = v;
      px = cx;
    });
  }
  out.push({ op: "clip", ...plot });
  if (a.ma50) curve(forStore(store).ma50, y, t.accent);
  if (a.ma200) curve(forStore(store).ma200, y, t.accentSecondary);

  const used: number[] = [];
  for (const mark of a.lines ?? []) {
    const x1 = x(mark.t1),
      x2 = x(mark.t2),
      y1 = y(mark.p1),
      y2 = y(mark.p2);
    if (![x1, x2, y1, y2].every(Number.isFinite)) continue;
    const flat = mark.p1 === mark.p2;
    const kind = "kind" in mark ? mark.kind : undefined;
    const bearish = kind === "resistance" || kind === "high" || (!flat && mark.p2 < mark.p1);
    const ink = kind === "midpoint" ? t.textMuted : bearish ? t.down : t.up;
    if ("evidence" in mark && Array.isArray(mark.evidence) && flat && "kind" in mark && mark.kind !== "midpoint") {
      for (const time of mark.evidence) {
        const b = store.at(store.indexOf(time));
        if (!b) continue;
        const yy = y(mark.kind === "support" || mark.kind === "low" ? b.l : b.h);
        line(x(time), y1, x(time), yy, ink);
        out.push({ op: "rect", x: x(time) - 2.5, y: yy - 2.5, w: 5, h: 5, fill: ink });
      }
    }
    line(x1, y1, flat ? plot.w : x2, y2, ink, 1.5, flat ? [5, 4] : []);
    if (!flat)
      for (const [cx, cy] of [
        [x1, y1],
        [x2, y2],
      ] as const)
        out.push({ op: "rect", x: cx - 2.5, y: cy - 2.5, w: 5, h: 5, fill: ink });
    if (mark.label && y2 >= 0 && y2 < plot.h && !used.some((v) => Math.abs(v - y2) < 25)) {
      const text = flat ? mark.label + "  " + formatPrice(mark.p1, input.priceFormat) : mark.label;
      label(text, flat ? 10 : Math.min(Math.max(8, x1), Math.max(8, plot.w - 115)), Math.max(13, y2 - 13), bearish ? t.text : ink);
      used.push(y2);
    }
  }
  out.push({ op: "unclip" });
  if (!p || !a.panel || a.panel === "none") return;
  const which = a.panel;
  const name = { volume: "Volume", flow: "Money flow · CMF 20", rsi: "RSI 14", macd: "MACD 12, 26, 9" }[which];
  line(0, p.y, p.w, p.y, t.gridStrong);
  if (which === "volume") {
    label(name + (bars.some((b) => Number.isFinite(b.v)) ? "" : " unavailable for this feed"), 10, p.y + 14);
    return;
  }
  const data = forStore(store),
    values = data[which];
  const visible = values.slice(start, start + bars.length).filter(Number.isFinite);
  if (!visible.length) {
    label(
      name +
        (which === "flow" && !bars.some((b) => Number.isFinite(b.v))
          ? " needs reported volume"
          : " · Waiting for more bars"),
      10,
      p.y + 16,
    );
    return;
  }
  const rsi = which === "rsi";
  const peak = Math.max(
    0.000001,
    ...visible.map(Math.abs),
    ...(which === "macd"
      ? data.signal
          .slice(start, start + bars.length)
          .filter(Number.isFinite)
          .map(Math.abs)
      : []),
  );
  const mid = p.y + p.h / 2 + 5;
  const scale = (v: number) => mid - (rsi ? (v - 50) / 50 : v / peak) * Math.max(4, p.h / 2 - 16);
  out.push({ op: "clip", ...p });
  for (const n of rsi ? [30, 70] : [0]) line(0, scale(n), p.w, scale(n), t.gridStrong, 1, [4, 4]);
  if (which === "macd" || which === "flow") {
    bars.forEach((b, i) => {
      const v = (which === "macd" ? data.histogram : values)[start + i]!;
      if (Number.isFinite(v))
        line(
          x(b.t),
          scale(0),
          x(b.t),
          scale(v),
          v >= 0 ? t.volumeUp : t.volumeDown,
          Math.max(1, ts.barSpacing * 0.68),
        );
    });
    if (which === "macd") curve(data.signal, scale, t.accentSecondary);
  }
  curve(values, scale, t.accent);
  const ix = start + bars.length - 1;
  const val = values[ix];
  label(
    name + (val !== undefined && Number.isFinite(val) ? "   " + val.toFixed(which === "flow" ? 3 : 2) : ""),
    10,
    p.y + 13,
  );
  out.push({ op: "unclip" });
  if (rsi) for (const n of [30, 70]) label(String(n), p.w + 8, scale(n));
  else label("0", p.w + 8, scale(0));
}
