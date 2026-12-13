import {forStore,structure} from "./analytics/studies.js";
/**
 * Headless chart controller implementing `ChartApi` over injected `Host` capabilities (WS4).
 *
 * Design guarantees (docs/04-api.md, docs/03-data-contracts.md):
 *   - Pure ES2022, zero DOM/timer/network/console globals (checked by `check-core-purity.mjs`).
 *   - Series data lives strictly inside `#private` fields; never returned directly or logged.
 *   - Every data call verifies `SeriesKey`; stale keys are dropped and counted (`staleDropped`).
 *   - Coalesced frame scheduling via `host.scheduler.requestFrame`, plus a 1s countdown/freshness
 *     timer via `host.scheduler.setTimer`.
 *   - `destroy()` emits `"destroy"` once, cancels all scheduler handles (`pending === 0`),
 *     clears all subscribers/stores/pending ranges, and turns every subsequent call into a safe no-op.
 */
import type { MoveMeasurement } from "./analytics/contracts.js";
import { computeGapRanges, type CoverageRecord, findGapAtTime, type TimeRange } from "./analytics/gaps.js";
import { measureMove } from "./analytics/ruler.js";
import { formingSlotOf, liveConeOrigin, projectCone, resolveConeOption } from "./analytics/cone.js";
import type {
  ChartApi,
  ChartDigest,
  ChartEvents,
  ChartOptions,
  CrosshairEvent,
  HistoryPage,
  NeedDataEvent,
  QuoteFreshness,
  SeriesKey,
  StatusEvent,
  Unsubscribe,
  ViewportEvent,
} from "./api.js";
import type { Cancel, Host } from "./host.js";
import type { AxisTick, PriceScale, SlotCalendar, TimeScale } from "./scale/contracts.js";
import { createPriceScale, formatPrice, generatePriceTicks } from "./scale/priceScale.js";
import { createTimeScale, generateTimeTicks } from "./scale/timeScale.js";
import { buildScene, type RulerRenderState } from "./scene/builder.js";
import type { Scene } from "./scene/displayList.js";
import { AxisWidthHysteresis, type ChartLayout, computeLayout } from "./scene/layout.js";
import { type ChartTheme, DARK_THEME, LIGHT_THEME } from "./scene/theme.js";
import { isValidTick } from "./series/resolve.js";
import { ReferenceSeriesStore } from "./series/store.js";
import {
  advanceFollowLive,
  anchorSwitchViewport,
  computeAutoscale,
  createInitialViewport,
  DEFAULT_RIGHT_OFFSET,
  reduceViewport,
  stepFling,
  type ViewportContext,
} from "./state/reducer.js";
import type { InspectState, Intent, ViewportState } from "./state/viewport.js";
import { createSlotCalendar } from "./time/calendar.js";
import { alignTime, bucketEnd, parseTimeframe, type Timeframe } from "./time/timeframe.js";
import {
  type Bar,
  BarFlag,
  type BarUpdate,
  type FeedState,
  type GapRange,
  type IngestStats,
  type SeriesDescriptor,
  type Tick,
} from "./types.js";

export interface HeadlessChart extends ChartApi {
  scene(): Scene;
  renderNow(): Scene;
  dispatch(intent: Intent): void;
  startRuler(x: number, y: number): void;
  updateRuler(x: number, y: number): void;
  finishRuler(): MoveMeasurement | null;
  clearRuler(): void;
  layout(): ChartLayout;
  onPaint(cb: (scene: Scene, dirty: { readonly base: boolean; readonly overlay: boolean }) => void): Unsubscribe;
  a11ySummary(): string;
  stats(): IngestStats;
}

const MAX_BARS_PER_STORE = 5_000;
const MAX_CACHED_STORES = 3; // active + 2 LRU
const INITIAL_HISTORY_BARS = 300;
const DEFAULT_WIDTH = 800;
const DEFAULT_HEIGHT = 500;
const DEFAULT_STALE_AFTER_MS = 60_000;
const FLING_STEP_MS = 16;

interface StoreEntry {
  readonly cacheKey: string;
  series: SeriesDescriptor;
  readonly timeframe: Timeframe;
  readonly calendar: SlotCalendar;
  readonly store: ReferenceSeriesStore;
  coverage: CoverageRecord[];
}

interface PendingEntry {
  readonly id: number;
  readonly key: SeriesKey;
  readonly from: number;
  readonly to: number;
}

interface PendingAnchor {
  readonly timeSec: number;
  readonly x: number;
}

type PaintCallback = (scene: Scene, dirty: { readonly base: boolean; readonly overlay: boolean }) => void;

type ListenerMap = {
  [K in keyof ChartEvents]: Set<(payload: ChartEvents[K]) => void>;
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function emptyIngestStats(staleDropped: number): IngestStats {
  return {
    ticksApplied: 0,
    ticksDuplicate: 0,
    ticksIgnoredFinal: 0,
    ticksLateDropped: 0,
    ticksInvalid: 0,
    barsApplied: 0,
    barsInvalid: 0,
    staleDropped,
  };
}

class HeadlessChartImpl implements HeadlessChart {
  readonly #host: Host;
  #options: ChartOptions;
  #width = DEFAULT_WIDTH;
  #height = DEFAULT_HEIGHT;
  #destroyed = false;

  #keySeq = 0;
  #pendingSeq = 0;
  #activeKey: SeriesKey | null = null;
  #series: SeriesDescriptor | null = null;
  #stores = new Map<string, StoreEntry>();
  #activeEntry: StoreEntry | null = null;
  #pending: PendingEntry[] = [];
  #pendingAnchor: PendingAnchor | null = null;
  #staleDropped = 0;

  #transport: FeedState = "idle";
  #simulated = false;
  #marketOpen: boolean | null = null;
  #lastQuoteMs: number | null = null;
  #lastStatusSignature = "";

  #viewport: ViewportState = createInitialViewport(0);
  #priceRangeCurrent: { readonly min: number; readonly max: number } | null = null;
  #allowAutoscaleContract = true;

  #axisHysteresis = new AxisWidthHysteresis(60, 2000);
  #axisSeeded = false;

  #hitFrame: {layout:ReturnType<typeof computeLayout>;timeScale:TimeScale;priceScale:PriceScale;gaps:readonly GapRange[];timeTicks:AxisTick[];priceTicks:AxisTick[];axisWidthChanged:boolean;builtAt:number}|null=null;
  #inspect: InspectState | null = null;
  #crosshair: CrosshairEvent | null = null;
  #ruler: RulerRenderState | null = null;
  #rulerOriginSlot: number | null = null;
  /** A measurement the user completed. It survives the switch back to panning (one-shot tools). */
  #rulerFinished = false;

  #dirtyBase = true;
  #dirtyOverlay = true;
  #lastScene: Scene | null = null;
  #frameCancel: Cancel | null = null;
  #timerCancel: Cancel | null = null;
  #flingCancel: Cancel | null = null;
  #flingVx = 0;
  #lastFlingMs = 0;

  #scrollBackKey: string | null = null;

  readonly #listeners: ListenerMap = {
    crosshair: new Set(),
    viewport: new Set(),
    needData: new Set(),
    status: new Set(),
    measure: new Set(),
    stats: new Set(),
    destroy: new Set(),
  };
  readonly #paintListeners = new Set<PaintCallback>();

  constructor(host: Host, options: ChartOptions = {}) {
    this.#host = host;
    this.#options = { ...options };
    if (options.cone !== undefined) this.#fitConeWhitespace();
    if (options.priceMode !== undefined) {
      this.#viewport = { ...this.#viewport, priceMode: options.priceMode };
    }
  }

  #theme(): ChartTheme {
    return this.#options.theme === "light" ? LIGHT_THEME : DARK_THEME;
  }

  #timeZone(): string {
    return this.#options.timeZone ?? "UTC";
  }

  #candleStyle(): "solid" | "hollow-up" {
    return this.#options.candleStyle ?? "solid";
  }

  #integrityOverlay(): boolean {
    return this.#options.integrityOverlay ?? true;
  }

  #emit<K extends keyof ChartEvents>(event: K, payload: ChartEvents[K]): void {
    const set = this.#listeners[event];
    if (set.size === 0) return;
    for (const cb of [...set]) {
      cb(payload);
    }
  }

  #countStale(n: number): void {
    const inc = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 1;
    this.#staleDropped += inc;
    this.#activeEntry?.store.countStale(inc);
    this.#emit("stats", this.stats());
  }

  #getOrCreateStoreEntry(series: SeriesDescriptor, tf: Timeframe): StoreEntry {
    const cacheKey = `${series.symbol}|${series.timeframe}`;
    const existing = this.#stores.get(cacheKey);
    if (existing !== undefined && existing.series.session === series.session) {
      existing.series = { ...series };
      this.#stores.delete(cacheKey);
      this.#stores.set(cacheKey, existing);
      return existing;
    }

    if (existing !== undefined) {
      this.#stores.delete(cacheKey);
    }

    const calendar = createSlotCalendar(series.session, tf, {
      timeZoneResolver: this.#host.timeZones,
    });
    const store = new ReferenceSeriesStore({ timeframe: tf });
    const entry: StoreEntry = {
      cacheKey,
      series: { ...series },
      timeframe: tf,
      calendar,
      store,
      coverage: [],
    };
    this.#stores.set(cacheKey, entry);

    while (this.#stores.size > MAX_CACHED_STORES) {
      const oldest = this.#stores.keys().next().value;
      if (oldest === undefined) break;
      this.#stores.delete(oldest);
    }
    return entry;
  }

  #computeStatus(nowMs: number): StatusEvent {
    let freshness: QuoteFreshness;
    const quoteAgeMs = this.#lastQuoteMs !== null ? Math.max(0, nowMs - this.#lastQuoteMs) : null;

    if (this.#marketOpen === false) {
      freshness = "market-closed";
    } else if (quoteAgeMs === null) {
      freshness = "quiet";
    } else {
      const staleMs =
        this.#series?.staleAfterMs !== undefined && Number.isFinite(this.#series.staleAfterMs) && this.#series.staleAfterMs > 0
          ? this.#series.staleAfterMs
          : DEFAULT_STALE_AFTER_MS;
      const quietMs = Math.min(staleMs, Math.max(5_000, Math.floor(staleMs * 0.5)));
      if (quoteAgeMs >= staleMs) {
        freshness = "stale";
      } else if (quoteAgeMs >= quietMs) {
        freshness = "quiet";
      } else {
        freshness = "fresh";
      }
    }

    let pendingRepairs = 0;
    if (this.#activeKey !== null) {
      for (const p of this.#pending) {
        if (p.key === this.#activeKey) pendingRepairs++;
      }
    }

    return {
      key: this.#activeKey,
      transport: this.#transport,
      freshness,
      quoteAgeMs,
      simulated: this.#simulated,
      pendingRepairs,
    };
  }

  #emitStatusIfChanged(nowMs = this.#host.clock.now()): StatusEvent {
    const status = this.#computeStatus(nowMs);
    const sig = `${status.key ?? ""}|${status.transport}|${status.freshness}|${status.simulated}|${status.pendingRepairs}`;
    if (sig !== this.#lastStatusSignature) {
      this.#lastStatusSignature = sig;
      this.#emit("status", status);
    }
    return status;
  }

  #emitViewport(timeScale: TimeScale): void {
    if (this.#activeEntry === null) return;
    const { from, to } = timeScale.visibleSlots();
    const ev: ViewportEvent = {
      from: this.#activeEntry.calendar.timeOf(from),
      to: this.#activeEntry.calendar.timeOf(to),
      followLive: this.#viewport.followLive,
    };
    this.#emit("viewport", ev);
  }

  #ensureTimer(): void {
    if (this.#destroyed || this.#activeKey === null || this.#timerCancel !== null) return;
    this.#timerCancel = this.#host.scheduler.setTimer(1000, () => {
      this.#timerCancel = null;
      if (this.#destroyed || this.#activeKey === null) return;
      const nowMs = this.#host.clock.now();
      const prevSig = this.#lastStatusSignature;
      const status = this.#emitStatusIfChanged(nowMs);
      const hasLastBar = this.#activeEntry !== null && this.#activeEntry.store.last() !== undefined;
      if (prevSig !== this.#lastStatusSignature || (hasLastBar && status.freshness !== "market-closed") || status.freshness === "stale") {
        this.#invalidate(false, true);
      }
      this.#ensureTimer();
    });
  }

  #cancelFrame(): void {
    if (this.#frameCancel !== null) {
      this.#frameCancel();
      this.#frameCancel = null;
    }
  }

  #cancelTimer(): void {
    if (this.#timerCancel !== null) {
      this.#timerCancel();
      this.#timerCancel = null;
    }
  }

  #stopFling(): void {
    this.#flingVx = 0;
    if (this.#flingCancel !== null) {
      this.#flingCancel();
      this.#flingCancel = null;
    }
  }

  #invalidate(base: boolean, overlay: boolean): void {
    if (this.#destroyed) return;
    if (base) this.#dirtyBase = true;
    if (overlay) this.#dirtyOverlay = true;
    if ((this.#dirtyBase || this.#dirtyOverlay) && this.#frameCancel === null) {
      this.#frameCancel = this.#host.scheduler.requestFrame(() => {
        this.#frameCancel = null;
        this.#flushFrame(true);
      });
    }
  }

  #latestExpectedSlot(entry: StoreEntry, nowMs: number): number {
    const nowSec = Math.floor(nowMs / 1000);
    const rawSlot = entry.calendar.slotAtOrAfter(nowSec);
    const clockSlot = entry.calendar.timeOf(rawSlot) > nowSec ? rawSlot - 1 : rawSlot;
    const lastBar = entry.store.last();
    if (lastBar !== undefined) {
      const lastDataSlot = entry.calendar.slotOf(lastBar.t);
      return nowMs > 0 ? Math.max(clockSlot, lastDataSlot) : lastDataSlot;
    }
    return clockSlot;
  }

  #pendingRangesForActive(): TimeRange[] {
    if (this.#activeKey === null) return [];
    const out: TimeRange[] = [];
    for (const p of this.#pending) {
      if (p.key === this.#activeKey) out.push({ from: p.from, to: p.to });
    }
    return out;
  }

  #isTimePending(t: number): boolean {
    if (this.#activeKey === null) return false;
    for (const p of this.#pending) {
      if (p.key === this.#activeKey && t >= p.from && t <= p.to) return true;
    }
    return false;
  }

  #computeVisiblePriceBounds(entry: StoreEntry, timeScale: TimeScale): {
    readonly min: number;
    readonly max: number;
    readonly base: number;
  } {
    const { store, calendar } = entry;
    const { from, to } = timeScale.visibleSlots();
    const startTime = calendar.timeOf(from);
    const endTime = calendar.timeOf(to);

    let dataMin = Infinity;
    let dataMax = -Infinity;
    let firstVisibleClose = Number.NaN;

    if (store.length > 0 && endTime >= startTime) {
      const rawStart = store.floorIndex(startTime);
      const startIdx = rawStart < 0 ? 0 : rawStart;
      for (let i = startIdx; i < store.length; i++) {
        const b = store.at(i);
        if (b === undefined) continue;
        if (b.t < startTime) continue;
        if (b.t > endTime) break;
        if (Number.isNaN(firstVisibleClose)) firstVisibleClose = b.c;
        if (b.l < dataMin) dataMin = b.l;
        if (b.h > dataMax) dataMax = b.h;
        if(this.#options.ma50 || this.#options.ma200){
          const values=forStore(store);
          for(const v of [this.#options.ma50?values.ma50[i]:undefined,this.#options.ma200?values.ma200[i]:undefined]){
            if(v!==undefined && Number.isFinite(v)){dataMin=Math.min(dataMin,v);dataMax=Math.max(dataMax,v);}
          }
        }
      }
    }

    // The expected-move cone is part of the picture: its visible 2σ band joins autoscale (as studies do),
    // so both bands keep their shape instead of being clipped. Memoised; no estimator work on pan or zoom.
    const cone = resolveConeOption(this.#options.cone);
    if (cone !== null && Number.isFinite(dataMin)) {
      const origin = liveConeOrigin(store, calendar, entry.timeframe, cone.anchorTime);
      if (origin !== null) {
        const p = projectCone(store, calendar, entry.timeframe, origin, cone.horizon, undefined, formingSlotOf(store, calendar));
        const outer = p.cone?.bands[p.cone.bands.length - 1];
        if (outer !== undefined) {
          for (let k = 0; k < outer.points.length; k += 3) {
            const slot = outer.points[k]!;
            if (slot < from) continue;
            if (slot > to) break;
            if (outer.points[k + 1]! > dataMax) dataMax = outer.points[k + 1]!;
            if (outer.points[k + 2]! < dataMin) dataMin = outer.points[k + 2]!;
          }
        }
      }
    }

    if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) {
      const nearestIdx = store.floorIndex(endTime);
      const refBar = nearestIdx >= 0 ? store.at(nearestIdx) : store.last();
      if (refBar !== undefined) {
        dataMin = refBar.l;
        dataMax = refBar.h;
        firstVisibleClose = refBar.c;
      } else {
        return { min: 0, max: 1, base: 1 };
      }
    }

    if (!Number.isFinite(firstVisibleClose)) {
      firstVisibleClose = store.first()?.c ?? dataMin;
    }

    if (this.#viewport.priceRange !== null) {
      return {
        min: this.#viewport.priceRange.min,
        max: this.#viewport.priceRange.max,
        base: firstVisibleClose,
      };
    }

    const scaled = computeAutoscale(this.#priceRangeCurrent, dataMin, dataMax, this.#allowAutoscaleContract);
    this.#priceRangeCurrent = scaled;
    this.#allowAutoscaleContract = false;
    return {
      min: scaled.min,
      max: scaled.max,
      base: firstVisibleClose,
    };
  }

  #buildScalesAndLayout(nowMs: number, updateHysteresis: boolean): {
    readonly layout: ChartLayout;
    readonly timeScale: TimeScale;
    readonly priceScale: PriceScale;
    readonly timeTicks: AxisTick[];
    readonly priceTicks: AxisTick[];
    readonly axisWidthChanged: boolean;
  } {
    const theme = this.#theme();
    const hasVolume = this.#options.panel!==undefined ? this.#options.panel!=="none" : (this.#series?.hasVolume ?? false);
    const prevAxisW = this.#axisHysteresis.currentWidth;

    const initialLayout = computeLayout(this.#width, this.#height, prevAxisW, hasVolume);
    const entry = this.#activeEntry;
    if (entry === null) {
      const fallbackCal = createSlotCalendar("24x7", parseTimeframe("1m"));
      const ts = createTimeScale(fallbackCal, this.#viewport.barSpacing, this.#viewport.rightSlot, initialLayout.plot.w);
      const ps = createPriceScale(0, 1, initialLayout.plot.h, this.#viewport.priceMode, 1);
      return {
        layout: initialLayout,
        timeScale: ts,
        priceScale: ps,
        timeTicks: [],
        priceTicks: [],
        axisWidthChanged: false,
      };
    }

    const tsDraft = createTimeScale(entry.calendar, this.#viewport.barSpacing, this.#viewport.rightSlot, initialLayout.plot.w);
    const bounds = this.#computeVisiblePriceBounds(entry, tsDraft);
    const ps = createPriceScale(bounds.min, bounds.max, initialLayout.plot.h, this.#viewport.priceMode, bounds.base);
    const priceTicks = generatePriceTicks(ps, entry.series.priceFormat, this.#host.text, theme.fonts.numeric);

    let axisWidthChanged = false;
    let layout = initialLayout;

    if (updateHysteresis && entry.store.length > 0) {
      let maxLabelW = 0;
      for (const tick of priceTicks) {
        const w = this.#host.text.measure(tick.label, theme.fonts.numeric);
        if (w > maxLabelW) maxLabelW = w;
      }
      const lastBar = entry.store.last();
      if (lastBar !== undefined) {
        const lastLabel = formatPrice(lastBar.c, entry.series.priceFormat, ps.mode, ps.base);
        const w = this.#host.text.measure(lastLabel, theme.fonts.numeric);
        if (w > maxLabelW) maxLabelW = w;
      }
      const requiredW = Math.max(48, Math.ceil(maxLabelW + 16));
      if (!this.#axisSeeded) {
        this.#axisHysteresis.reset(requiredW);
        this.#axisSeeded = true;
      } else {
        this.#axisHysteresis.update(requiredW, nowMs);
      }

      const nextLayout = computeLayout(this.#width, this.#height, this.#axisHysteresis.currentWidth, hasVolume);
      if (nextLayout.priceAxis.w !== initialLayout.priceAxis.w) {
        axisWidthChanged = true;
        layout = nextLayout;
      }
    }

    const ts =
      layout.plot.w === tsDraft.width
        ? tsDraft
        : createTimeScale(entry.calendar, this.#viewport.barSpacing, this.#viewport.rightSlot, layout.plot.w);
    const timeTicks = generateTimeTicks(
      ts,
      entry.timeframe,
      this.#timeZone(),
      this.#host.timeZones,
      this.#host.text,
      theme.fonts.numeric,
    );

    return {
      layout,
      timeScale: ts,
      priceScale: ps,
      timeTicks,
      priceTicks,
      axisWidthChanged,
    };
  }

  #buildFrameScene(dirtyBase: boolean, dirtyOverlay: boolean): {
    readonly scene: Scene;
    readonly dirty: { readonly base: boolean; readonly overlay: boolean };
  } {
    const nowMs = this.#host.clock.now();
    const theme = this.#theme();
    const entry = this.#activeEntry;
    // Reuse frame geometry during a hover burst. A clock tick can still advance
    // missing-slot boundaries and axis-width hysteresis.
    const cached=!dirtyBase && this.#hitFrame && Math.floor(nowMs/1000)===Math.floor(this.#hitFrame.builtAt/1000)
      ?this.#hitFrame:null;
    const { layout, timeScale, priceScale, timeTicks, priceTicks, axisWidthChanged } = cached??this.#buildScalesAndLayout(nowMs, true);

    const effectiveDirtyBase =
      dirtyBase ||
      axisWidthChanged ||
      this.#lastScene === null ||
      this.#lastScene.width !== this.#width ||
      this.#lastScene.height !== this.#height;
    const effectiveDirtyOverlay = dirtyOverlay || effectiveDirtyBase || this.#lastScene === null;

    if (entry === null) {
      const fallbackTf = parseTimeframe("1m");
      const fallbackCal = createSlotCalendar("24x7", fallbackTf);
      const fallbackStore = new ReferenceSeriesStore({ timeframe: fallbackTf });
      const status = this.#computeStatus(nowMs);
      const scene = buildScene({
        width: this.#width,
        height: this.#height,
        layout,
        theme,
        candleStyle: this.#candleStyle(),
        integrityOverlay: this.#integrityOverlay(),
        store: fallbackStore,
        calendar: fallbackCal,
        timeframe: fallbackTf,
        priceFormat: { precision: 2, minMove: 0.01 },
        hasVolume: false,
        timeScale,
        priceScale,
        timeTicks: [],
        priceTicks: [],
        viewport: this.#viewport,
        inspect: null,
        crosshair: null,
        ruler: null,
        gaps: [],
        status,
        latestExpectedSlot: 0,
        nowMs,
        timeZone: this.#timeZone(),
        timeZones: this.#host.timeZones,
        dirtyLayers: { base: effectiveDirtyBase, overlay: effectiveDirtyOverlay },
        previousScene: this.#lastScene,
        text: this.#host.text,
      });
      return { scene, dirty: { base: effectiveDirtyBase, overlay: effectiveDirtyOverlay } };
    }

    const status = this.#computeStatus(nowMs);
    const { from, to } = timeScale.visibleSlots();
    const latestExpectedSlot = this.#latestExpectedSlot(entry, nowMs);
    const gaps = cached?.gaps??computeGapRanges(
      entry.store,
      entry.calendar,
      from,
      to,
      entry.coverage,
      this.#pendingRangesForActive(),
      latestExpectedSlot,
    );

    this.#hitFrame={layout,timeScale,priceScale,gaps,timeTicks,priceTicks,axisWidthChanged:false,builtAt:nowMs};
    if (this.#inspect !== null) {
      this.#refreshCrosshairFromInspect(entry, timeScale, priceScale, gaps);
    }

    let analysis=this.#options;
    if(analysis.levels && effectiveDirtyBase){
      const store=entry.store;
      let end=store.floorIndex(entry.calendar.timeOf(Math.floor(to)));
      while(end>=0 && bucketEnd(store.at(end)!.t,entry.timeframe)*1000>nowMs)end--;
      const start=Math.max(0,store.floorIndex(entry.calendar.timeOf(Math.ceil(from))-1)+1,end-119);
      const marks=structure(store.slice(start,end+1));
      const kinds=analysis.levelKinds??["support","resistance","trend"];
      analysis={...analysis,lines:[...marks.filter(m=>kinds.includes(m.kind)),...analysis.lines??[]]};
      this.#options.onAnalysis?.(marks);
    }

    const scene = buildScene({
      width: this.#width,
      height: this.#height,
      layout,
      theme,
      candleStyle: this.#candleStyle(),
      integrityOverlay: this.#integrityOverlay(),
      store: entry.store,
      calendar: entry.calendar,
      timeframe: entry.timeframe,
      priceFormat: entry.series.priceFormat,
      analysis,
      hasVolume: entry.series.hasVolume,
      timeScale,
      priceScale,
      timeTicks,
      priceTicks,
      viewport: this.#viewport,
      inspect: this.#inspect,
      crosshair: this.#crosshair,
      ruler: this.#ruler,
      gaps,
      status,
      latestExpectedSlot,
      nowMs,
      timeZone: this.#timeZone(),
      timeZones: this.#host.timeZones,
      dirtyLayers: { base: effectiveDirtyBase, overlay: effectiveDirtyOverlay },
      previousScene: this.#lastScene,
      text: this.#host.text,
    });

    return { scene, dirty: { base: effectiveDirtyBase, overlay: effectiveDirtyOverlay } };
  }

  #flushFrame(notifySubscribers: boolean): Scene {
    const reqBase = this.#dirtyBase;
    const reqOverlay = this.#dirtyOverlay;
    this.#dirtyBase = false;
    this.#dirtyOverlay = false;

    const { scene, dirty } = this.#buildFrameScene(reqBase, reqOverlay);
    this.#lastScene = scene;
    if(dirty.base && this.#options.onReadout){
      const store=this.#activeEntry?.store, last=store?.last();
      this.#options.onReadout(last && store ? {
        price:last.c,previous:store.at(store.length-2)?.c??last.o,time:last.t,
        bars:store.length,hasVolume:Number.isFinite(last.v),quoteMs:this.#lastQuoteMs,
      } : null);
    }

    if (notifySubscribers && (reqBase || reqOverlay || dirty.base || dirty.overlay)) {
      for (const cb of [...this.#paintListeners]) {
        cb(scene, dirty);
      }
    }
    return scene;
  }

  #refreshCrosshairFromInspect(
    entry: StoreEntry,
    timeScale: TimeScale,
    priceScale: PriceScale,
    gaps: readonly GapRange[],
  ): void {
    const inspect = this.#inspect;
    if (inspect === null) return;
    const slot = Math.round(timeScale.xToSlot(inspect.x));
    const t = entry.calendar.timeOf(slot);
    const idx = entry.store.indexOf(t);
    const cell = idx >= 0 ? entry.store.at(idx) ?? null : null;
    const bar: Bar | null =
      cell !== null
        ? { t: cell.t, o: cell.o, h: cell.h, l: cell.l, c: cell.c, v: cell.v }
        : null;
    const price =
      inspect.y >= 0 && inspect.y <= priceScale.height
        ? priceScale.yToPrice(inspect.y)
        : null;
    const gap = cell === null ? findGapAtTime(gaps, t) : null;
    const revision = cell !== null ? entry.store.revisionDetail(t) : null;
    const pending = this.#isTimePending(t);

    this.#inspect = {
      x: inspect.x,
      y: inspect.y,
      slot,
      price: price ?? inspect.price,
    };
    this.#crosshair = {
      time: t,
      bar,
      price: price !== null && Number.isFinite(price) ? price : null,
      gap,
      revision,
      pending,
    };
  }

  #viewportContext(entry: StoreEntry, layout: ChartLayout): ViewportContext {
    const first = entry.store.first();
    const last = entry.store.last();
    const firstDataSlot = first !== undefined ? entry.calendar.slotOf(first.t) : 0;
    const lastDataSlot = last !== undefined ? entry.calendar.slotOf(last.t) : 0;
    return {
      width: layout.plot.w,
      height: layout.plot.h,
      firstDataSlot,
      lastDataSlot,
      minPrice: this.#priceRangeCurrent?.min ?? (first?.l ?? 0),
      maxPrice: this.#priceRangeCurrent?.max ?? (last?.h ?? 1),
      currentPriceRange: this.#priceRangeCurrent,
    };
  }

  #maybeEmitScrollBack(entry: StoreEntry, timeScale: TimeScale): void {
    if (this.#activeKey === null || entry.store.length === 0) return;
    const first = entry.store.first();
    if (first === undefined) return;
    const firstSlot = entry.calendar.slotOf(first.t);
    const { from } = timeScale.visibleSlots();
    if (from >= firstSlot - 1) return;

    const reqTo = entry.calendar.timeOf(firstSlot - 1);
    const reqFrom = entry.calendar.timeOf(Math.min(from, firstSlot - INITIAL_HISTORY_BARS));
    const covered = entry.coverage.some((c) => c.from <= reqFrom && c.to >= reqTo);
    if (covered || this.#isTimePending(reqTo)) return;

    const dedupeKey = `${this.#activeKey}|${reqFrom}|${reqTo}`;
    if (this.#scrollBackKey === dedupeKey) return;
    this.#scrollBackKey = dedupeKey;

    this.#emit("needData", {
      key: this.#activeKey,
      series: { ...entry.series },
      reason: "scroll-back",
      from: reqFrom,
      to: reqTo,
    });
  }

  #scheduleFling(): void {
    if (this.#destroyed || this.#flingCancel !== null || Math.abs(this.#flingVx) === 0) return;
    this.#flingCancel = this.#host.scheduler.setTimer(FLING_STEP_MS, () => {
      this.#flingCancel = null;
      if (this.#destroyed || this.#activeEntry === null) return;
      const nowMs = this.#host.clock.now();
      const dtMs = Math.max(1, nowMs - this.#lastFlingMs);
      this.#lastFlingMs = nowMs;

      const prevRight = this.#viewport.rightSlot;
      const prevFollow = this.#viewport.followLive;
      const stepped = stepFling(this.#viewport, this.#flingVx, dtMs);
      this.#viewport = stepped.state;
      this.#flingVx = stepped.nextVx;
      this.#allowAutoscaleContract = true;

      if (this.#viewport.rightSlot !== prevRight || this.#viewport.followLive !== prevFollow) {
        const layout = this.layout();
        const ts = createTimeScale(this.#activeEntry.calendar, this.#viewport.barSpacing, this.#viewport.rightSlot, layout.plot.w);
        this.#emitViewport(ts);
        if (this.#flingVx > 0) this.#maybeEmitScrollBack(this.#activeEntry, ts);
      }

      this.#invalidate(true, true);
      if (stepped.active) this.#scheduleFling();
    });
  }

  setSeries(series: SeriesDescriptor): SeriesKey {
    if (this.#destroyed) return "" as SeriesKey;
    const tf = parseTimeframe(series.timeframe);
    const key = `${series.symbol}|${series.timeframe}#${++this.#keySeq}` as SeriesKey;

    this.#stopFling();
    this.#pending = [];
    this.#pendingAnchor = null;
    this.#inspect = null;
    this.#crosshair = null;
    this.#ruler = null;
    this.#rulerOriginSlot = null;
    this.#lastQuoteMs = null;
    this.#scrollBackKey = null;
    this.#priceRangeCurrent = null;
    this.#allowAutoscaleContract = true;
    this.#axisSeeded = false;

    this.#stores.clear();
    const entry = this.#getOrCreateStoreEntry(series, tf);
    this.#activeKey = key;
    this.#series = { ...series };
    this.#activeEntry = entry;

    const nowSec = Math.floor(this.#host.clock.now() / 1000);
    const nowSlot = entry.calendar.slotAtOrAfter(nowSec);
    const lastBar = entry.store.last();
    const anchorSlot = lastBar !== undefined ? entry.calendar.slotOf(lastBar.t) : nowSlot;
    this.#viewport = createInitialViewport(anchorSlot, {
      priceMode: this.#options.priceMode ?? this.#viewport.priceMode,
      ...(this.#options.barSpacing !== undefined ? { barSpacing: this.#options.barSpacing } : {}),
    });
    this.#fitConeWhitespace();

    const to = entry.calendar.timeOf(nowSlot);
    const from = entry.calendar.timeOf(nowSlot - (INITIAL_HISTORY_BARS - 1));
    const needEvent: NeedDataEvent = {
      key,
      series: { ...series },
      reason: "initial",
      from,
      to,
    };

    this.#ensureTimer();
    this.#emitStatusIfChanged();
    this.#emit("needData", needEvent);
    this.#invalidate(true, true);
    return key;
  }

  setTimeframe(timeframe: string): SeriesKey {
    if (this.#destroyed) return "" as SeriesKey;
    if (this.#series === null || this.#activeEntry === null) {
      throw new RangeError("setTimeframe requires an active series (call setSeries first).");
    }
    const newTf = parseTimeframe(timeframe);
    const prevSeries = this.#series;
    const prevEntry = this.#activeEntry;
    const currentLayout = this.layout();
    const plotW = currentLayout.plot.w;
    const oldCal = prevEntry.calendar;
    const oldTs = createTimeScale(oldCal, this.#viewport.barSpacing, this.#viewport.rightSlot, plotW);

    let anchorTimeSec: number;
    let anchorX: number;

    if (this.#crosshair !== null && this.#crosshair.time !== null) {
      anchorTimeSec = this.#crosshair.time;
      anchorX = oldTs.slotToX(oldCal.slotOf(anchorTimeSec));
    } else {
      const centerSlot = Math.round(oldTs.xToSlot(plotW * 0.5));
      const centerTime = oldCal.timeOf(centerSlot);
      const firstBar = prevEntry.store.first();
      const lastBar = prevEntry.store.last();
      if (
        plotW > 0 &&
        (firstBar === undefined || lastBar === undefined || (centerTime >= firstBar.t && centerTime <= lastBar.t))
      ) {
        anchorTimeSec = centerTime;
        anchorX = oldTs.slotToX(centerSlot);
      } else if (lastBar !== undefined) {
        anchorTimeSec = lastBar.t;
        anchorX = oldTs.slotToX(oldCal.slotOf(lastBar.t));
      } else {
        anchorTimeSec = centerTime;
        anchorX = plotW * 0.5;
      }
    }

    this.#stopFling();
    this.#pending = [];
    this.#inspect = null;
    this.#crosshair = null;
    this.#ruler = null;
    this.#rulerOriginSlot = null;
    this.#scrollBackKey = null;
    this.#priceRangeCurrent = null;
    this.#allowAutoscaleContract = true;
    this.#axisSeeded = false;

    const nextSeries: SeriesDescriptor = { ...prevSeries, timeframe };
    const nextKey = `${nextSeries.symbol}|${nextSeries.timeframe}#${++this.#keySeq}` as SeriesKey;
    const nextEntry = this.#getOrCreateStoreEntry(nextSeries, newTf);

    this.#activeKey = nextKey;
    this.#series = nextSeries;
    this.#activeEntry = nextEntry;

    this.#viewport = anchorSwitchViewport(
      this.#viewport,
      oldCal,
      nextEntry.calendar,
      anchorTimeSec,
      anchorX,
      plotW,
    );
    this.#pendingAnchor = { timeSec: anchorTimeSec, x: anchorX };

    const nowSec = Math.floor(this.#host.clock.now() / 1000);
    const nowSlot = nextEntry.calendar.slotAtOrAfter(nowSec);
    const nextTs = createTimeScale(nextEntry.calendar, this.#viewport.barSpacing, this.#viewport.rightSlot, plotW);
    const { from: visFrom, to: visTo } = nextTs.visibleSlots();
    const reqToSlot = Math.max(nowSlot, visTo);
    const reqFromSlot = Math.min(reqToSlot - (INITIAL_HISTORY_BARS - 1), visFrom);

    this.#emitStatusIfChanged();
    this.#emit("needData", {
      key: nextKey,
      series: { ...nextSeries },
      reason: "initial",
      from: nextEntry.calendar.timeOf(reqFromSlot),
      to: nextEntry.calendar.timeOf(reqToSlot),
    });
    this.#emitViewport(nextTs);
    this.#invalidate(true, true);
    return nextKey;
  }

  replaceHistory(key: SeriesKey, bars: readonly Bar[]): void {
    if (this.#destroyed) return;
    if (key !== this.#activeKey || this.#activeEntry === null) {
      this.#countStale(Math.max(1, bars.length));
      return;
    }

    const entry = this.#activeEntry;
    let toLoad = bars;
    if (bars.length > MAX_BARS_PER_STORE) {
      toLoad = [...bars].sort((a, b) => a.t - b.t).slice(-MAX_BARS_PER_STORE);
    }

    entry.coverage = [];
    this.#pending = this.#pending.filter((p) => p.key !== key);
    this.#pendingAnchor = null;
    this.#priceRangeCurrent = null;
    this.#allowAutoscaleContract = true;
    this.#axisSeeded = false;
    this.#scrollBackKey = null;

    const cs = entry.store.setHistory(toLoad, this.#host.clock.now());
    const lastBar = entry.store.last();
    if (lastBar !== undefined) {
      this.#viewport = createInitialViewport(entry.calendar.slotOf(lastBar.t), {
        barSpacing: this.#viewport.barSpacing,
        followLive: true,
        rightOffsetSlots: this.#viewport.rightOffsetSlots,
        priceMode: this.#viewport.priceMode,
      });
    } else {
      this.#inspect = null;
      this.#crosshair = null;
      this.#ruler = null;
      this.#rulerOriginSlot = null;
    }

    this.#emit("stats", this.stats());
    const ts = createTimeScale(entry.calendar, this.#viewport.barSpacing, this.#viewport.rightSlot, this.layout().plot.w);
    if (cs.reset) {
      this.#emitViewport(ts);
    }
    this.#emitStatusIfChanged();
    this.#invalidate(true, true);
  }

  mergeHistory(key: SeriesKey, page: HistoryPage): void {
    if (this.#destroyed) return;
    if (key !== this.#activeKey || this.#activeEntry === null) {
      this.#countStale(Math.max(1, page.bars.length));
      return;
    }

    const entry = this.#activeEntry;
    const prevLast = entry.store.last()?.t;
    const hadNoBars = entry.store.length === 0;
    if(entry.store.length<3)this.#allowAutoscaleContract=true;

    let bars = page.bars;
    if (bars.length > MAX_BARS_PER_STORE) {
      bars = [...bars].sort((a, b) => a.t - b.t).slice(-MAX_BARS_PER_STORE);
    }

    const earliestExisting = entry.store.length >= MAX_BARS_PER_STORE ? entry.store.first()?.t : undefined;
    const updates: BarUpdate[] = [];
    for (const bar of bars) {
      if (earliestExisting !== undefined && bar.t < earliestExisting) continue;
      if (Number.isInteger(bar.t) && Number.isFinite(page.asOf)) {
        const endMs = bucketEnd(bar.t, entry.timeframe) * 1000;
        if (endMs <= page.asOf) {
          updates.push({ bar, authority: "final", asOf: page.asOf });
        } else {
          updates.push({
            bar,
            authority: "snapshot",
            asOf: page.asOf,
            ...(page.cutoff !== undefined ? { cutoff: page.cutoff } : {}),
          });
        }
      } else {
        updates.push({ bar, authority: "final", asOf: page.asOf });
      }
    }

    const cs = entry.store.mergeBars(updates);

    if (
      page.coverage !== undefined &&
      Number.isFinite(page.coverage.from) &&
      Number.isFinite(page.coverage.to) &&
      page.coverage.from <= page.coverage.to
    ) {
      const cov = page.coverage;
      entry.coverage.push({
        from: cov.from,
        to: cov.to,
        absentMeans: page.absentMeans ?? "unknown",
      });
      this.#pending = this.#pending.filter(
        (p) => p.key !== key || p.to < cov.from || p.from > cov.to,
      );
    }

    if (cs.needsRepair.length > 0) {
      this.#emit("needData", {
        key,
        series: { ...entry.series },
        reason: "late-ticks",
        from: Math.min(...cs.needsRepair),
        to: Math.max(...cs.needsRepair),
      });
    }

    const layout = this.layout();
    if (this.#pendingAnchor !== null) {
      this.#viewport = anchorSwitchViewport(
        this.#viewport,
        entry.calendar,
        entry.calendar,
        this.#pendingAnchor.timeSec,
        this.#pendingAnchor.x,
        layout.plot.w,
      );
      const lastBar = entry.store.last();
      if (lastBar !== undefined) {
        const liveEdge = entry.calendar.slotOf(lastBar.t) + this.#viewport.rightOffsetSlots;
        if (this.#viewport.rightSlot < liveEdge - 0.5) {
          this.#viewport = { ...this.#viewport, followLive: false };
        }
      }
      this.#pendingAnchor = null;
      this.#allowAutoscaleContract = true;
    } else if ((hadNoBars || cs.appended || prevLast === undefined) && this.#viewport.followLive) {
      const lastBar = entry.store.last();
      if (lastBar !== undefined) {
        this.#viewport = advanceFollowLive(this.#viewport, entry.calendar.slotOf(lastBar.t));
      }
      if (hadNoBars) {
        this.#allowAutoscaleContract = true;
      }
    }

    if (cs.touched !== null || cs.reset) {
      this.#emit("stats", this.stats());
    }
    this.#emitStatusIfChanged();
    this.#invalidate(true, true);
  }

  pushTicks(key: SeriesKey, ticks: readonly Tick[]): void {
    if (this.#destroyed) return;
    if (key !== this.#activeKey || this.#activeEntry === null) {
      this.#countStale(Math.max(1, ticks.length));
      return;
    }

    const entry = this.#activeEntry;
    const cs = entry.store.applyTicks(ticks);

    if (cs.touched!==null && ticks.some(isValidTick)) {
      this.#lastQuoteMs = this.#host.clock.now();
    }

    if (cs.needsRepair.length > 0) {
      this.#emit("needData", {
        key,
        series: { ...entry.series },
        reason: "late-ticks",
        from: Math.min(...cs.needsRepair),
        to: Math.max(...cs.needsRepair),
      });
    }

    if(cs.appended && entry.store.length<=3)this.#allowAutoscaleContract=true;
    if (cs.appended && this.#viewport.followLive) {
      const lastBar = entry.store.last();
      if (lastBar !== undefined) {
        this.#viewport = advanceFollowLive(this.#viewport, entry.calendar.slotOf(lastBar.t));
      }
    }

    if (cs.touched !== null) {
      this.#emit("stats", this.stats());
      this.#invalidate(true, true);
    } else if (this.#lastQuoteMs !== null) {
      this.#invalidate(false, true);
    }

    this.#emitStatusIfChanged();
    this.#ensureTimer();
  }

  pushBars(key: SeriesKey, updates: readonly BarUpdate[]): void {
    if (this.#destroyed) return;
    if (key !== this.#activeKey || this.#activeEntry === null) {
      this.#countStale(Math.max(1, updates.length));
      return;
    }

    const entry = this.#activeEntry;
    const prevApplied = entry.store.stats.barsApplied;
    const cs = entry.store.mergeBars(updates);

    if (entry.store.stats.barsApplied > prevApplied) {
      this.#lastQuoteMs = this.#host.clock.now();
    }

    if (cs.appended && this.#viewport.followLive) {
      const lastBar = entry.store.last();
      if (lastBar !== undefined) {
        this.#viewport = advanceFollowLive(this.#viewport, entry.calendar.slotOf(lastBar.t));
      }
    }

    if (cs.touched !== null) {
      this.#emit("stats", this.stats());
      this.#invalidate(true, true);
    }
    this.#emitStatusIfChanged();
    this.#ensureTimer();
  }

  setTransportState(state: FeedState): void {
    if (this.#destroyed) return;
    if (this.#transport === state) return;
    this.#transport = state;
    this.#emitStatusIfChanged();
    this.#invalidate(false, true);
  }

  setSourceStatus(status: { readonly simulated?: boolean; readonly marketOpen?: boolean | null }): void {
    if (this.#destroyed) return;
    let changed = false;
    if (status.simulated !== undefined && status.simulated !== this.#simulated) {
      this.#simulated = status.simulated;
      changed = true;
    }
    if (status.marketOpen !== undefined && status.marketOpen !== this.#marketOpen) {
      this.#marketOpen = status.marketOpen;
      changed = true;
    }
    if (changed) {
      this.#emitStatusIfChanged();
      this.#invalidate(false, true);
    }
  }

  markPending(key: SeriesKey, from: number, to: number): Unsubscribe {
    if (this.#destroyed) return () => {};
    if (key !== this.#activeKey || this.#activeEntry === null) {
      this.#countStale(1);
      return () => {};
    }
    if (!Number.isFinite(from) || !Number.isFinite(to)) return () => {};

    const id = ++this.#pendingSeq;
    const entry: PendingEntry = {
      id,
      key,
      from: Math.min(from, to),
      to: Math.max(from, to),
    };
    this.#pending.push(entry);
    this.#emitStatusIfChanged();
    this.#invalidate(true, true);

    let cancelled = false;
    return () => {
      if (cancelled || this.#destroyed) return;
      cancelled = true;
      const idx = this.#pending.findIndex((p) => p.id === id);
      if (idx >= 0) {
        this.#pending.splice(idx, 1);
        this.#emitStatusIfChanged();
        this.#invalidate(true, true);
      }
    };
  }

  digest(key: SeriesKey, from: number, to: number): ChartDigest | null {
    if (this.#destroyed || key !== this.#activeKey || this.#activeEntry === null) return null;
    if (!Number.isFinite(from) || !Number.isFinite(to)) return null;

    const entry = this.#activeEntry;
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    const alignedFrom = alignTime(lo, entry.timeframe);
    const alignedTo = alignTime(hi, entry.timeframe);

    const startSlot = entry.calendar.slotAtOrAfter(alignedFrom);
    let expectedSlots = 0;
    if (entry.calendar.timeOf(startSlot) <= alignedTo) {
      const endCand = entry.calendar.slotAtOrAfter(alignedTo);
      const endSlot = entry.calendar.timeOf(endCand) > alignedTo ? endCand - 1 : endCand;
      if (endSlot >= startSlot) {
        expectedSlots = endSlot - startSlot + 1;
      }
    }

    const sd = entry.store.digest(alignedFrom, alignedTo);
    return {
      key,
      from: alignedFrom,
      to: alignedTo,
      expectedSlots,
      bars: sd.count,
      missingSlots: Math.max(0, expectedSlots - sd.count),
      revised: sd.revised,
      conflicts: sd.conflicts,
      hash: sd.hash,
    };
  }

  setOptions(options: ChartOptions): void {
    if (this.#destroyed) return;
    // One-shot tools: switching back to panning keeps a finished measurement on screen; choosing a tool
    // (or abandoning one mid-drag) clears it.
    if (options.tool !== undefined && this.#options.tool !== options.tool && (options.tool !== "move" || !this.#rulerFinished)) {
      this.clearRuler();
    }
    if(options.ma50!==undefined||options.ma200!==undefined)this.#allowAutoscaleContract=true;
    const prevMode = this.#viewport.priceMode;
    this.#options = { ...this.#options, ...options };
    if (options.cone !== undefined) this.#fitConeWhitespace();
    if (options.priceMode !== undefined && options.priceMode !== prevMode) {
      this.#viewport = { ...this.#viewport, priceMode: options.priceMode, priceRange: null };
      this.#priceRangeCurrent = null;
      this.#allowAutoscaleContract = true;
    }
    this.#invalidate(true, true);
  }

  /**
   * The live cone projects into future slots, so the live edge keeps room for it: horizon + 3 slots,
   * capped at 45% of the plot (35% on phones) so the chart stays a chart. Pinned cones sit over history and need none.
   * Turning the cone off restores the default right offset. Only the offset changes; a user who has
   * scrolled away from the live edge keeps their place.
   */
  #fitConeWhitespace(): void {
    const cone = resolveConeOption(this.#options.cone);
    let offset = DEFAULT_RIGHT_OFFSET;
    if (cone !== null && cone.anchorTime === undefined) {
      const horizon = cone.horizon;
      const plotW = this.layout().plot.w;
      // Phones keep more of the screen for candles.
      const share = plotW > 0 && plotW < 480 ? 0.35 : 0.45;
      const cap = plotW > 0 ? Math.floor((plotW * share) / this.#viewport.barSpacing) : horizon + 3;
      offset = Math.max(DEFAULT_RIGHT_OFFSET, Math.min(horizon + 3, cap));
    }
    const delta = offset - this.#viewport.rightOffsetSlots;
    if (delta === 0) return;
    this.#viewport = {
      ...this.#viewport,
      rightOffsetSlots: offset,
      rightSlot: this.#viewport.followLive ? this.#viewport.rightSlot + delta : this.#viewport.rightSlot,
    };
  }

  resize(width?: number, height?: number): void {
    if (this.#destroyed) return;
    let changed = false;
    if (width !== undefined && Number.isFinite(width) && width > 0 && width !== this.#width) {
      this.#width = width;
      changed = true;
    }
    if (height !== undefined && Number.isFinite(height) && height > 0 && height !== this.#height) {
      this.#height = height;
      changed = true;
    }
    if (changed) {
      this.#fitConeWhitespace();
      this.#invalidate(true, true);
    }
  }

  goLive(): void {
    this.dispatch({ kind: "goLive" });
  }

  fitAll(): void {
    this.dispatch({ kind: "fitAll" });
  }

  dispatch(intent: Intent): void {
    if (this.#destroyed) return;

    if (intent.kind === "resize") {
      this.resize(intent.width, intent.height);
      return;
    }

    if (intent.kind === "stopMotion") {
      this.#stopFling();
      return;
    }

    if (intent.kind === "hoverEnd") {
      if (this.#inspect !== null || this.#crosshair !== null) {
        this.#inspect = null;
        this.#crosshair = null;
        this.#emit("crosshair", {
          time: null,
          bar: null,
          price: null,
          gap: null,
          revision: null,
          pending: false,
        });
        this.#invalidate(false, true);
      }
      return;
    }

    const entry = this.#activeEntry;
    if (entry === null) return;

    if (intent.kind === "hover") {
      const nowMs = this.#host.clock.now();
      const cached=this.#dirtyBase?null:this.#hitFrame;
      const { layout, timeScale, priceScale } = cached??this.#buildScalesAndLayout(nowMs, false);
      const { from, to } = timeScale.visibleSlots();
      const gaps = cached?.gaps??computeGapRanges(
        entry.store,
        entry.calendar,
        from,
        to,
        entry.coverage,
        this.#pendingRangesForActive(),
        this.#latestExpectedSlot(entry, nowMs),
      );
      this.#inspect = {
        x: intent.x,
        y: intent.y,
        slot: Math.round(timeScale.xToSlot(intent.x)),
        price: priceScale.yToPrice(clamp(intent.y, 0, Math.max(1, layout.plot.h))),
      };
      this.#refreshCrosshairFromInspect(entry, timeScale, priceScale, gaps);
      if (this.#crosshair !== null) {
        this.#emit("crosshair", this.#crosshair);
      }
      this.#invalidate(false, true);
      return;
    }

    if (intent.kind === "fling") {
      this.#stopFling();
      if (!Number.isFinite(intent.vx) || Math.abs(intent.vx) < 0.01) return;
      this.#flingVx = intent.vx;
      this.#lastFlingMs = this.#host.clock.now();
      this.#scheduleFling();
      return;
    }

    this.#stopFling();
    const layout = this.layout();
    const ctx = this.#viewportContext(entry, layout);
    const prev = this.#viewport;
    const next = reduceViewport(prev, intent, ctx);
    this.#viewport = next;
    this.#pendingAnchor = null;

    if (
      intent.kind === "panBy" ||
      intent.kind === "zoomAt" ||
      intent.kind === "fitAll" ||
      intent.kind === "goLive" ||
      intent.kind === "resetPrice" ||
      intent.kind === "setPriceMode"
    ) {
      this.#allowAutoscaleContract = true;
    }
    if (intent.kind === "resetPrice" || intent.kind === "fitAll" || intent.kind === "setPriceMode") {
      this.#priceRangeCurrent = null;
    }

    const ts = createTimeScale(entry.calendar, next.barSpacing, next.rightSlot, layout.plot.w);
    if (next.rightSlot !== prev.rightSlot || next.barSpacing !== prev.barSpacing || next.followLive !== prev.followLive) {
      this.#emitViewport(ts);
      if (intent.kind === "panBy" && intent.dx > 0) {
        this.#maybeEmitScrollBack(entry, ts);
      }
    }

    this.#invalidate(true, true);
  }

  startRuler(x: number, y: number): void {
    if (this.#destroyed || this.#activeEntry === null) return;
    void y;
    const entry = this.#activeEntry;
    const layout = this.layout();
    const ts = createTimeScale(entry.calendar, this.#viewport.barSpacing, this.#viewport.rightSlot, layout.plot.w);
    const slot = Math.round(ts.xToSlot(x));
    const lastBar = entry.store.last();
    const excludeFormingSlot =
      lastBar !== undefined && (lastBar.flags & BarFlag.FINAL) === 0
        ? entry.calendar.slotOf(lastBar.t)
        : undefined;
    const measurement = measureMove(entry.store, entry.calendar, slot, slot, undefined, excludeFormingSlot);
    this.#rulerOriginSlot = slot;
    this.#rulerFinished = false;
    this.#ruler = {
      fromSlot: measurement.fromSlot,
      toSlot: measurement.toSlot,
      fromPrice: measurement.fromPrice,
      toPrice: measurement.toPrice,
      measurement,
    };
    this.#invalidate(false, true);
  }

  updateRuler(x: number, y: number): void {
    if (this.#destroyed || this.#activeEntry === null || this.#rulerOriginSlot === null) return;
    void y;
    const entry = this.#activeEntry;
    const layout = this.layout();
    const ts = createTimeScale(entry.calendar, this.#viewport.barSpacing, this.#viewport.rightSlot, layout.plot.w);
    const toSlot = Math.round(ts.xToSlot(x));
    const lastBar = entry.store.last();
    const excludeFormingSlot =
      lastBar !== undefined && (lastBar.flags & BarFlag.FINAL) === 0
        ? entry.calendar.slotOf(lastBar.t)
        : undefined;
    const measurement = measureMove(
      entry.store,
      entry.calendar,
      this.#rulerOriginSlot,
      toSlot,
      undefined,
      excludeFormingSlot,
    );
    this.#ruler = {
      fromSlot: measurement.fromSlot,
      toSlot: measurement.toSlot,
      fromPrice: measurement.fromPrice,
      toPrice: measurement.toPrice,
      measurement,
    };
    this.#invalidate(false, true);
  }

  finishRuler(): MoveMeasurement | null {
    if (this.#destroyed || this.#ruler === null) return null;
    const measurement = this.#ruler.measurement;
    this.#rulerFinished = true;
    this.#emit("measure", measurement);
    this.#invalidate(false, true);
    return measurement;
  }

  clearRuler(): void {
    if (this.#destroyed) return;
    this.#rulerFinished = false;
    if (this.#ruler !== null || this.#rulerOriginSlot !== null) {
      this.#ruler = null;
      this.#rulerOriginSlot = null;
      this.#invalidate(false, true);
    }
  }

  layout(): ChartLayout {
    return computeLayout(
      this.#width,
      this.#height,
      this.#axisHysteresis.currentWidth,
      this.#options.panel!==undefined ? this.#options.panel!=="none" : (this.#series?.hasVolume ?? false),
    );
  }

  scene(): Scene {
    if (this.#lastScene !== null) return this.#lastScene;
    if (this.#destroyed) {
      return { width: this.#width, height: this.#height, layers: { base: [], overlay: [] } };
    }
    const { scene } = this.#buildFrameScene(true, true);
    this.#lastScene = scene;
    return scene;
  }

  renderNow(): Scene {
    if (this.#destroyed) {
      return this.#lastScene ?? { width: this.#width, height: this.#height, layers: { base: [], overlay: [] } };
    }
    this.#cancelFrame();
    return this.#flushFrame(true);
  }

  on<K extends keyof ChartEvents>(event: K, cb: (payload: ChartEvents[K]) => void): Unsubscribe {
    if (this.#destroyed) return () => {};
    const set = this.#listeners[event];
    set.add(cb);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      set.delete(cb);
    };
  }

  onPaint(cb: PaintCallback): Unsubscribe {
    if (this.#destroyed) return () => {};
    this.#paintListeners.add(cb);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#paintListeners.delete(cb);
    };
  }

  a11ySummary(): string {
    if (this.#destroyed || this.#options.a11ySummary === false) return "";
    if (this.#series === null || this.#activeEntry === null) {
      return "Tape B Bars: no active series";
    }
    const entry = this.#activeEntry;
    const status = this.#computeStatus(this.#host.clock.now());
    const lastBar = entry.store.last();
    const lastStr =
      lastBar !== undefined
        ? formatPrice(lastBar.c, entry.series.priceFormat, "linear")
        : "none";

    const layout = this.layout();
    const ts = createTimeScale(entry.calendar, this.#viewport.barSpacing, this.#viewport.rightSlot, layout.plot.w);
    const { from, to } = ts.visibleSlots();
    const startTime = entry.calendar.timeOf(from);
    const endTime = entry.calendar.timeOf(to);

    let visHigh = -Infinity;
    let visLow = Infinity;
    if (entry.store.length > 0 && endTime >= startTime) {
      const rawStart = entry.store.floorIndex(startTime);
      const startIdx = rawStart < 0 ? 0 : rawStart;
      for (let i = startIdx; i < entry.store.length; i++) {
        const b = entry.store.at(i);
        if (b === undefined) continue;
        if (b.t < startTime) continue;
        if (b.t > endTime) break;
        if (b.h > visHigh) visHigh = b.h;
        if (b.l < visLow) visLow = b.l;
      }
    }

    const highStr = Number.isFinite(visHigh) ? formatPrice(visHigh, entry.series.priceFormat, "linear") : "none";
    const lowStr = Number.isFinite(visLow) ? formatPrice(visLow, entry.series.priceFormat, "linear") : "none";
    const simTag = status.simulated ? ", simulated" : "";

    return `Tape B Bars: ${entry.series.symbol} ${entry.series.timeframe}, last ${lastStr}, visible low ${lowStr} high ${highStr}, transport ${status.transport}, freshness ${status.freshness}${simTag}`;
  }

  stats(): IngestStats {
    if (this.#activeEntry === null) {
      return emptyIngestStats(this.#staleDropped);
    }
    return {
      ...this.#activeEntry.store.stats,
      staleDropped: this.#staleDropped,
    };
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;

    const destroyCallbacks = [...this.#listeners.destroy];
    for (const cb of destroyCallbacks) {
      cb({ reason: "destroy" });
    }

    this.#cancelFrame();
    this.#cancelTimer();
    this.#stopFling();

    this.#listeners.crosshair.clear();
    this.#listeners.viewport.clear();
    this.#listeners.needData.clear();
    this.#listeners.status.clear();
    this.#listeners.measure.clear();
    this.#listeners.stats.clear();
    this.#listeners.destroy.clear();
    this.#paintListeners.clear();

    this.#stores.clear();
    this.#activeEntry = null;
    this.#hitFrame=null;
    this.#activeKey = null;
    this.#series = null;
    this.#pending = [];
    this.#pendingAnchor = null;
    this.#inspect = null;
    this.#crosshair = null;
    this.#ruler = null;
    this.#rulerOriginSlot = null;
  }
}

export function createHeadlessChart(host: Host, options?: ChartOptions): HeadlessChart {
  return new HeadlessChartImpl(host, options);
}
