/**
 * Browser ChartApi host implementation (`createChart`, WS5).
 *
 * Mounts two stacked canvases (`base` and `overlay`) inside a host-owned
 * wrapper inside `container`, observes container size without layout feedback
 * loops, resizes backing stores strictly inside the rAF paint callback (zero
 * blank frames), and releases every listener, observer, timer, frame, and
 * canvas surface on `destroy()`.
 */
import {
  type Bar,
  type BarUpdate,
  type ChartApi,
  type ChartDigest,
  type ChartEvents,
  type ChartOptions,
  createHeadlessChart,
  type FeedState,
  type HistoryPage,
  type SeriesDescriptor,
  type SeriesKey,
  type Tick,
  type Unsubscribe,
} from "@tape-b-bars/core";
import {
  createBrowserClock,
  createBrowserScheduler,
  createBrowserTextMeasurer,
  createBrowserTimeZoneResolver,
} from "./host.js";
import { attachInputAdapters } from "./input.js";
import { paintLayer, syncCanvasBackingStore } from "./painter.js";

function measureContainer(container: HTMLElement): { w: number; h: number } {
  const rect = container.getBoundingClientRect();
  const w = Math.floor(rect.width || container.clientWidth || 800);
  const h = Math.floor(rect.height || container.clientHeight || 500);
  return { w: Math.max(200, w), h: Math.max(120, h) };
}

function createStackedCanvas(zIndex: string): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.style.position = "absolute";
  c.style.inset = "0";
  c.style.width = "100%";
  c.style.height = "100%";
  c.style.display = "block";
  c.style.zIndex = zIndex;
  c.style.pointerEvents = "none";
  return c;
}

export function createChart(container: HTMLElement, options: ChartOptions = {}): ChartApi {
  let currentOptions: ChartOptions = { ...options };
  let destroyed = false;

  const controller = new AbortController();
  const scheduler = createBrowserScheduler();
  const clock = createBrowserClock();
  const timeZones = createBrowserTimeZoneResolver();

  const wrapper = document.createElement("div");
  wrapper.className = "tape-b-bars-host";
  wrapper.tabIndex = 0;
  wrapper.setAttribute("role", "region");
  wrapper.setAttribute("aria-label", "Tape B Bars financial chart");
  wrapper.style.position = "relative";
  wrapper.style.width = "100%";
  wrapper.style.height = "100%";
  wrapper.style.overflow = "hidden";
  wrapper.style.userSelect = "none";
  wrapper.style.outline = "none";
  wrapper.style.touchAction = (!currentOptions.tool||currentOptions.tool==="move") && (currentOptions.touchScroll ?? "vertical") === "vertical" ? "pan-y" : "none";

  const baseCanvas = createStackedCanvas("1");
  const overlayCanvas = createStackedCanvas("2");
  const baseCtx = baseCanvas.getContext("2d");
  const overlayCtx = overlayCanvas.getContext("2d");

  const a11yEl = document.createElement("div");
  a11yEl.setAttribute("aria-live", "polite");
  a11yEl.style.position = "absolute";
  a11yEl.style.width = "1px";
  a11yEl.style.height = "1px";
  a11yEl.style.overflow = "hidden";
  a11yEl.style.clip = "rect(0 0 0 0)";
  a11yEl.style.whiteSpace = "nowrap";

  wrapper.appendChild(baseCanvas);
  wrapper.appendChild(overlayCanvas);
  wrapper.appendChild(a11yEl);
  container.appendChild(wrapper);

  let headlessRef: ReturnType<typeof createHeadlessChart> | null = null;

  const textMeasurer = createBrowserTextMeasurer(controller.signal, () => {
    if (destroyed || headlessRef === null) return;
    // Re-measure and schedule one repaint when IBM Plex Mono finishes loading.
    headlessRef.setOptions({});
  });

  const headless = createHeadlessChart(
    {
      clock,
      scheduler,
      text: textMeasurer,
      timeZones,
    },
    currentOptions,
  );
  headlessRef = headless;

  const initSize = measureContainer(container);
  headless.resize(initSize.w, initSize.h);

  let lastA11y = "";
  const unsubPaint = headless.onPaint((scene, dirty) => {
    if (destroyed) return;
    const dpr = typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;

    const baseResized = syncCanvasBackingStore(baseCanvas, scene.width, scene.height, dpr);
    const overlayResized = syncCanvasBackingStore(overlayCanvas, scene.width, scene.height, dpr);

    if (baseCtx !== null && (dirty.base || baseResized)) {
      paintLayer(baseCtx, scene.layers.base ?? [], dpr, scene.width, scene.height);
    }
    if (overlayCtx !== null && (dirty.overlay || overlayResized)) {
      paintLayer(overlayCtx, scene.layers.overlay ?? [], dpr, scene.width, scene.height);
    }

    if (currentOptions.a11ySummary !== false) {
      const nextSummary = headless.a11ySummary();
      if (nextSummary !== lastA11y) {
        lastA11y = nextSummary;
        a11yEl.textContent = nextSummary;
      }
    } else if (lastA11y !== "") {
      lastA11y = "";
      a11yEl.textContent = "";
    }
  });

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver((entries) => {
      if (destroyed) return;
      const entry = entries[0];
      if (!entry) return;
      const w = Math.floor(entry.contentRect.width);
      const h = Math.floor(entry.contentRect.height);
      if (w > 0 && h > 0) {
        headless.resize(w, h);
      }
    });
    resizeObserver.observe(container);
  }

  // Drawing tools capture one pointer. Ordinary chart gestures use the existing adapters.
  let point:{t:number;p:number}|null=null;
  let origin:typeof point | {t:number;p:number}=null;
  let pointer:number|null=null;
  headless.on("crosshair",e=>{point=e.time!==null && e.price!==null?{t:e.time,p:e.price}:null;});
  const capture={signal:controller.signal,capture:true,passive:false};
  const drawing=()=>currentOptions.tool==="trend"||currentOptions.tool==="measure";
  // Two fingers always navigate, even with a tool selected: a second finger cancels the drawing in
  // progress and the pinch goes to the normal touch adapter until every finger lifts.
  let gesture=false;
  const cancelDrawing=()=>{
    if(pointer!==null){try{wrapper.releasePointerCapture(pointer);}catch{/* already released */}}
    origin=null;pointer=null;headless.clearRuler();headless.setOptions({lines:currentOptions.lines??[]});
  };
  for(const type of ["touchstart","touchmove","touchend","touchcancel"]){
    wrapper.addEventListener(type,e=>{
      const touches=(e as TouchEvent).touches.length;
      if(type==="touchstart"&&touches>=2&&drawing()&&!gesture){gesture=true;cancelDrawing();}
      if(gesture){if(touches===0)gesture=false;return;}
      if(drawing()){e.stopImmediatePropagation();if(e.cancelable)e.preventDefault();}
    },capture);
  }
  // One-shot measure: a finished measurement stays on screen after the tool switches back to panning,
  // until the next press on the chart (TradingView's convention) or Escape.
  wrapper.addEventListener("pointerdown",()=>{if(!drawing())headless.clearRuler();},capture);
  wrapper.addEventListener("keydown",e=>{if((e as KeyboardEvent).key==="Escape")headless.clearRuler();},{signal:controller.signal});
  const handleDrawing=(e:PointerEvent)=>{
    if(!drawing()||gesture)return;
    if(e.type==="pointerdown"&&e.pointerType==="touch"&&pointer!==null&&pointer!==e.pointerId){
      // Second finger: this is a pinch, not a drawing.
      gesture=true;cancelDrawing();return;
    }
    e.stopImmediatePropagation();
    e.preventDefault();
    const rect=wrapper.getBoundingClientRect();
    const x=e.clientX-rect.left,y=e.clientY-rect.top;
    const start=e.type==="pointerdown",end=e.type==="pointerup";
    if(start && pointer===null && e.button===0){pointer=e.pointerId;wrapper.setPointerCapture(e.pointerId);}
    if(pointer!==e.pointerId)return;
    if(e.type==="pointercancel"||e.type==="lostpointercapture"){
      origin=null;pointer=null;headless.clearRuler();headless.setOptions({lines:currentOptions.lines??[]});return;
    }
    if(end)pointer=null;
    if(currentOptions.tool==="measure"){
      if(start)headless.startRuler(x,y);
      else headless.updateRuler(x,y);
      if(end)headless.finishRuler();
      return;
    }
    headless.dispatch({kind:"hover",x,y});
    if(start)origin=point;
    if(!point||!origin)return;
    const line={t1:origin.t,p1:origin.p,t2:point.t,p2:point.p,author:"user" as const};
    const prior=currentOptions.lines??[];
    headless.setOptions({lines:end?prior:[...prior,line]});
    if(end){
      origin=null;
      if(line.t1!==line.t2)currentOptions.onTrend?.(line);
    }
  };
  for(const type of ["pointerdown","pointermove","pointerup","pointercancel","lostpointercapture"] as const)
    wrapper.addEventListener(type,handleDrawing,capture);

  attachInputAdapters({
    target: wrapper,
    chart: headless,
    scheduler,
    signal: controller.signal,
    getWheelMode: () => currentOptions.wheel ?? "modifier",
    getTouchScrollMode: () => currentOptions.touchScroll ?? "vertical",
  });

  return {
    setSeries(series: SeriesDescriptor): SeriesKey {
      return headless.setSeries(series);
    },
    setTimeframe(timeframe: string): SeriesKey {
      return headless.setTimeframe(timeframe);
    },
    replaceHistory(key: SeriesKey, bars: readonly Bar[]): void {
      headless.replaceHistory(key, bars);
    },
    mergeHistory(key: SeriesKey, page: HistoryPage): void {
      headless.mergeHistory(key, page);
    },
    pushTicks(key: SeriesKey, ticks: readonly Tick[]): void {
      headless.pushTicks(key, ticks);
    },
    pushBars(key: SeriesKey, updates: readonly BarUpdate[]): void {
      headless.pushBars(key, updates);
    },
    setTransportState(state: FeedState): void {
      headless.setTransportState(state);
    },
    setSourceStatus(status: { readonly simulated?: boolean; readonly marketOpen?: boolean | null }): void {
      headless.setSourceStatus(status);
    },
    markPending(key: SeriesKey, from: number, to: number): Unsubscribe {
      return headless.markPending(key, from, to);
    },
    digest(key: SeriesKey, from: number, to: number): ChartDigest | null {
      return headless.digest(key, from, to);
    },
    setOptions(next: ChartOptions): void {
      if (destroyed) return;
      if(next.tool && next.tool!==currentOptions.tool){pointer=null;origin=null;}
      currentOptions = { ...currentOptions, ...next };
      wrapper.style.touchAction = (!currentOptions.tool||currentOptions.tool==="move") && (currentOptions.touchScroll ?? "vertical") === "vertical" ? "pan-y" : "none";
      headless.setOptions(next);
    },
    resize(width?: number, height?: number): void {
      if (destroyed) return;
      if (width !== undefined && height !== undefined) {
        headless.resize(width, height);
        return;
      }
      const measured = measureContainer(container);
      headless.resize(width ?? measured.w, height ?? measured.h);
    },
    goLive(): void {
      headless.goLive();
    },
    fitAll(): void {
      headless.fitAll();
    },
    on<K extends keyof ChartEvents>(event: K, cb: (payload: ChartEvents[K]) => void): Unsubscribe {
      return headless.on(event, cb);
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      headless.destroy();
      unsubPaint();
      controller.abort();
      if (resizeObserver !== null) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      scheduler.cancelAll();
      baseCanvas.width = 0;
      baseCanvas.height = 0;
      overlayCanvas.width = 0;
      overlayCanvas.height = 0;
      wrapper.remove();
    },
  };
}
