/**
 * Price axis scale (linear, log, percent), label formatting and nice-number
 * collision-free tick generation (WS2).
 *
 * Pure ES2022: no Intl, no DOM.
 */
import type { FontSpec, TextMeasurer } from "../scene/displayList.js";
import type { PriceFormat } from "../types.js";
import type { AxisTick, PriceScale, PriceScaleMode } from "./contracts.js";

const LOG_FLOOR = 1e-15;
const NICE_MULTS = [1, 2, 2.5, 5] as const;

function cleanZero(n: number): number {
  return n === 0 ? 0 : n;
}

export function createPriceScale(
  min: number,
  max: number,
  height: number,
  mode: PriceScaleMode = "linear",
  base?: number,
): PriceScale {
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 0;

  if (mode === "log") {
    const rawMin = Number.isFinite(min) ? Math.max(LOG_FLOOR, min) : 1;
    const rawMax = Number.isFinite(max) ? Math.max(LOG_FLOOR, max) : rawMin * 10;
    const lo = Math.min(rawMin, rawMax);
    const hi = Math.max(rawMin, rawMax);
    const effMin = hi <= lo ? Math.max(LOG_FLOOR, lo * 0.99) : lo;
    const effMax = hi <= lo ? Math.max(effMin * 10, lo * 1.01) : hi;
    const logMin = Math.log(effMin);
    const logMax = Math.log(effMax);
    const logSpan = logMax - logMin;
    const safeBase =
      base !== undefined && Number.isFinite(base) && base > 0
        ? base
        : lo;

    const priceToY = (price: number): number => {
      if (safeHeight === 0) return 0;
      const clamped = Math.max(LOG_FLOOR, price);
      return cleanZero(safeHeight - ((Math.log(clamped) - logMin) / logSpan) * safeHeight);
    };
    const yToPrice = (y: number): number => {
      if (safeHeight === 0) return Math.exp((logMin + logMax) / 2);
      return Math.exp(logMin + ((safeHeight - y) / safeHeight) * logSpan);
    };

    return {
      mode,
      min: lo,
      max: hi,
      height: safeHeight,
      base: safeBase,
      priceToY,
      yToPrice,
    };
  }

  const rawMin = Number.isFinite(min) ? min : 0;
  const rawMax = Number.isFinite(max) ? max : rawMin + 1;
  const lo = Math.min(rawMin, rawMax);
  const hi = Math.max(rawMin, rawMax);
  let effMin = lo;
  let effMax = hi;
  if (effMax <= effMin) {
    const pad = Math.max(Math.abs(lo) * 0.01, 1e-6);
    effMin = lo - pad;
    effMax = lo + pad;
  }
  const span = effMax - effMin;
  const safeBase =
    base !== undefined && Number.isFinite(base) && base !== 0
      ? base
      : lo !== 0
        ? lo
        : 1;

  const priceToY = (price: number): number => {
    if (safeHeight === 0) return 0;
    return cleanZero(safeHeight - ((price - effMin) / span) * safeHeight);
  };
  const yToPrice = (y: number): number => {
    if (safeHeight === 0) return cleanZero((effMin + effMax) / 2);
    return cleanZero(effMin + ((safeHeight - y) / safeHeight) * span);
  };

  return {
    mode,
    min: lo,
    max: hi,
    height: safeHeight,
    base: safeBase,
    priceToY,
    yToPrice,
  };
}

export function formatPrice(
  price: number,
  format: PriceFormat,
  mode: PriceScaleMode = "linear",
  base?: number,
): string {
  if (!Number.isFinite(price)) return "—";

  if (mode === "percent") {
    const ref = base !== undefined && Number.isFinite(base) && base !== 0 ? base : 1;
    const pct = ((price - ref) / Math.abs(ref)) * 100;
    if (!Number.isFinite(pct)) return "—";
    const absFixed = Math.abs(pct).toFixed(2);
    if (absFixed === "0.00") return "0.00%";
    return pct > 0 ? `+${absFixed}%` : `-${absFixed}%`;
  }

  if(format.usd){
    const [whole,cents]=Math.abs(price).toFixed(2).split(".");
    return (price<=-0.005?"−$":"$")+whole!.replace(/\B(?=(\d{3})+(?!\d))/g,",")+"."+cents;
  }
  const prec = Number.isFinite(format.precision)
    ? Math.max(0, Math.min(20, Math.trunc(format.precision)))
    : 2;
  const s = price.toFixed(prec);
  return /^-0(?:\.0+)?$/.test(s) ? s.slice(1) : s;
}

function isMultipleOf(step: number, quantum: number): boolean {
  if (!(quantum > 0) || !Number.isFinite(quantum)) return true;
  const ratio = step / quantum;
  return ratio >= 1 - 1e-9 && Math.abs(Math.round(ratio) - ratio) < 1e-6;
}

function chooseNiceStep(rawStep: number, minStep: number, precQuantum: number): number {
  const target = Math.max(rawStep, minStep, 1e-12);
  let exp = Math.floor(Math.log10(target));
  for (let iter = 0; iter < 30; iter++) {
    const pow = Math.pow(10, exp);
    for (const m of NICE_MULTS) {
      const cand = Number((m * pow).toPrecision(12));
      if (cand + 1e-15 < target) continue;
      if (!isMultipleOf(cand, precQuantum)) continue;
      return cand;
    }
    exp += 1;
  }
  return target;
}

interface PriceCandidate {
  readonly pos: number;
  readonly label: string;
  readonly weight: number;
}

function filterPriceCollisions(candidates: readonly PriceCandidate[], minGapPx: number): AxisTick[] {
  const sorted = [...candidates].sort((a, b) => b.weight - a.weight || a.pos - b.pos);
  const accepted: PriceCandidate[] = [];
  for (const c of sorted) {
    let collides = false;
    for (const a of accepted) {
      if (Math.abs(c.pos - a.pos) < minGapPx) {
        collides = true;
        break;
      }
    }
    if (!collides) accepted.push(c);
  }
  accepted.sort((a, b) => a.pos - b.pos);
  return accepted.map(({ pos, label, weight }) => ({ pos, label, weight }));
}

export function generatePriceTicks(
  scale: PriceScale,
  format: PriceFormat,
  textMeasurer: TextMeasurer,
  font: FontSpec,
): AxisTick[] {
  if (
    !Number.isFinite(scale.height) ||
    scale.height <= 0 ||
    !Number.isFinite(scale.min) ||
    !Number.isFinite(scale.max)
  ) {
    return [];
  }

  const fontSize = Number.isFinite(font.size) && font.size > 0 ? font.size : 11;
  const minGapPx = Math.max(fontSize * 2, 20);
  const targetGapPx = Math.max(fontSize * 3.5, 40);

  if (scale.max <= scale.min) {
    const pos = cleanZero(scale.priceToY(scale.min));
    if (pos < 0 || pos > scale.height) return [];
    const label = formatPrice(scale.min, format, scale.mode, scale.base);
    textMeasurer.measure(label, font);
    return [{ pos, label, weight: 1 }];
  }

  const maxTicks = Math.max(2, Math.floor(scale.height / targetGapPx));
  const candidates: PriceCandidate[] = [];

  const pushCandidate = (price: number, weight: number): void => {
    const rawPos = scale.priceToY(price);
    if (!Number.isFinite(rawPos)) return;
    if (rawPos < -1e-6 || rawPos > scale.height + 1e-6) return;
    const pos = cleanZero(Math.min(scale.height, Math.max(0, rawPos)));
    const label = formatPrice(price, format, scale.mode, scale.base);
    textMeasurer.measure(label, font);
    candidates.push({ pos, label, weight });
  };

  if (scale.mode === "percent") {
    const ref = Number.isFinite(scale.base) && scale.base !== 0 ? scale.base : 1;
    const absRef = Math.abs(ref);
    const pctMin = ((scale.min - ref) / absRef) * 100;
    const pctMax = ((scale.max - ref) / absRef) * 100;
    const step = chooseNiceStep((pctMax - pctMin) / maxTicks, 0.01, 0.01);
    const iStart = Math.ceil(pctMin / step - 1e-9);
    const iEnd = Math.floor(pctMax / step + 1e-9);
    for (let i = iStart; i <= iEnd && candidates.length < 200; i++) {
      const pct = Number((i * step).toPrecision(12));
      const price = ref + (pct / 100) * absRef;
      const weight = Math.abs(pct) < 1e-9 ? 2 : 1;
      pushCandidate(price, weight);
    }
    return filterPriceCollisions(candidates, minGapPx);
  }

  if (scale.mode === "log" && scale.max / Math.max(LOG_FLOOR, scale.min) >= 2.2) {
    const minExp = Math.floor(Math.log10(Math.max(LOG_FLOOR, scale.min)));
    const maxExp = Math.ceil(Math.log10(Math.max(LOG_FLOOR, scale.max)));
    const decades = maxExp - minExp + 1;
    if (decades > maxTicks * 2) {
      const expStep = Math.max(1, Math.ceil(decades / maxTicks));
      for (let e = minExp; e <= maxExp; e += expStep) {
        pushCandidate(Math.pow(10, e), 2);
      }
    } else {
      const mults = decades > maxTicks ? ([1] as const) : ([1, 2, 5] as const);
      for (let e = minExp; e <= maxExp; e++) {
        const pow = Math.pow(10, e);
        for (const m of mults) {
          const p = Number((m * pow).toPrecision(12));
          if (p >= scale.min * (1 - 1e-9) && p <= scale.max * (1 + 1e-9)) {
            pushCandidate(p, m === 1 ? 2 : 1);
          }
        }
      }
    }
    return filterPriceCollisions(candidates, minGapPx);
  }

  // Linear (or narrow log where max/min < 2.2)
  const prec = Number.isFinite(format.precision)
    ? Math.max(0, Math.min(12, Math.trunc(format.precision)))
    : 2;
  const precQuantum = Math.pow(10, -prec);
  const minMove =
    Number.isFinite(format.minMove) && format.minMove > 0 ? format.minMove : precQuantum;

  const step = chooseNiceStep((scale.max - scale.min) / maxTicks, minMove, precQuantum);
  const iStart = Math.ceil(scale.min / step - 1e-9);
  const iEnd = Math.floor(scale.max / step + 1e-9);
  for (let i = iStart; i <= iEnd && candidates.length < 200; i++) {
    const price = cleanZero(Number((i * step).toPrecision(12)));
    pushCandidate(price, 1);
  }

  return filterPriceCollisions(candidates, minGapPx);
}
