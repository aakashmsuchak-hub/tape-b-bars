/**
 * Browser input adapter translating pointer, wheel, touch, and keyboard events
 * into pure core intents and ruler actions (WS5, docs/04-api.md).
 *
 * Every listener is bound with `{ signal }` from one instance AbortController
 * and every timer goes through the counting Scheduler, guaranteeing 0 leaks on
 * destroy().
 */
import type { ChartLayout, HeadlessChart, Scheduler } from "@tape-b-bars/core";

export interface InputAdapterConfig {
  readonly target: HTMLElement;
  readonly chart: HeadlessChart;
  readonly scheduler: Scheduler;
  readonly signal: AbortSignal;
  getWheelMode: () => "zoom" | "modifier";
  getTouchScrollMode: () => "vertical" | "none";
}

const LONG_PRESS_MS = 350;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DIST_PX = 24;
const TOUCH_SLOP_PX = 6;

export function attachInputAdapters(cfg: InputAdapterConfig): void {
  const { target, chart, scheduler, signal } = cfg;

  function toLocal(clientX: number, clientY: number): { x: number; y: number } {
    const r = target.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  }

  function inPriceAxis(x: number, layout: ChartLayout): boolean {
    return x >= layout.priceAxis.x;
  }

  // ---------- Pointer (mouse / pen) ----------
  type PointerDragMode = "none" | "pan" | "scalePrice" | "ruler";
  let dragMode: PointerDragMode = "none";
  let activePointerId: number | null = null;
  let lastPx = 0;
  let lastPy = 0;
  let dragMoved = false;
  let lastMoveTimeMs = 0;
  let lastVx = 0;

  target.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      if (e.button !== 0) return;

      target.focus({ preventScroll: true });
      chart.dispatch({ kind: "stopMotion" });

      const pos = toLocal(e.clientX, e.clientY);
      const layout = chart.layout();
      activePointerId = e.pointerId;
      lastPx = pos.x;
      lastPy = pos.y;
      dragMoved = false;
      lastMoveTimeMs = e.timeStamp;
      lastVx = 0;

      if (e.shiftKey && !inPriceAxis(pos.x, layout)) {
        dragMode = "ruler";
        chart.startRuler(pos.x, pos.y);
      } else if (inPriceAxis(pos.x, layout)) {
        dragMode = "scalePrice";
      } else {
        dragMode = "pan";
      }

      try {
        target.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic events in tests may lack capture state.
      }
      e.preventDefault();
    },
    { signal },
  );

  target.addEventListener(
    "pointermove",
    (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const pos = toLocal(e.clientX, e.clientY);

      if (dragMode !== "none" && activePointerId === e.pointerId) {
        const dx = pos.x - lastPx;
        const dy = pos.y - lastPy;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) dragMoved = true;

        const dt = Math.max(1, e.timeStamp - lastMoveTimeMs);
        lastVx = dx / dt;
        lastMoveTimeMs = e.timeStamp;
        lastPx = pos.x;
        lastPy = pos.y;

        if (dragMode === "ruler") {
          chart.updateRuler(pos.x, pos.y);
        } else if (dragMode === "scalePrice") {
          if (dy !== 0) {
            chart.dispatch({ kind: "scalePrice", factor: Math.exp(dy * 0.006) });
          }
        } else if (dragMode === "pan") {
          chart.dispatch({ kind: "panBy", dx, dy });
          // Keep the crosshair and readout on the candle under the pointer, not where the drag began.
          chart.dispatch({ kind: "hover", x: pos.x, y: pos.y });
        }
        return;
      }

      const layout = chart.layout();
      if (pos.x >= 0 && pos.x <= layout.plot.w && pos.y >= 0 && pos.y <= layout.plot.h) {
        chart.dispatch({ kind: "hover", x: pos.x, y: pos.y });
      } else {
        chart.dispatch({ kind: "hoverEnd" });
      }
    },
    { signal },
  );

  function finishPointer(e: PointerEvent): void {
    if (e.pointerType === "touch") return;
    if (activePointerId !== e.pointerId) return;

    const prevMode = dragMode;
    dragMode = "none";
    activePointerId = null;

    try {
      if (target.hasPointerCapture(e.pointerId)) {
        target.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    if (prevMode === "ruler") {
      chart.finishRuler();
    } else if (prevMode === "pan" && dragMoved) {
      if (e.timeStamp - lastMoveTimeMs < 80 && Math.abs(lastVx) > 0.08) {
        chart.dispatch({ kind: "fling", vx: lastVx });
      }
    }
  }

  target.addEventListener("pointerup", finishPointer, { signal });
  target.addEventListener("pointercancel", finishPointer, { signal });
  target.addEventListener(
    "pointerleave",
    (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      if (dragMode === "none") {
        chart.dispatch({ kind: "hoverEnd" });
      }
    },
    { signal },
  );

  target.addEventListener(
    "dblclick",
    (e: MouseEvent) => {
      const pos = toLocal(e.clientX, e.clientY);
      const layout = chart.layout();
      if (inPriceAxis(pos.x, layout)) {
        chart.dispatch({ kind: "resetPrice" });
      } else {
        chart.clearRuler();
        chart.dispatch({ kind: "resetPrice" });
        chart.fitAll();
      }
    },
    { signal },
  );

  // ---------- Wheel ----------
  target.addEventListener(
    "wheel",
    (e: WheelEvent) => {
      const mode = cfg.getWheelMode();
      const hasModifier = e.ctrlKey || e.metaKey;
      if (mode === "modifier" && !hasModifier) {
        // Allow host page scrolling when wheel="modifier".
        return;
      }
      e.preventDefault();
      const pos = toLocal(e.clientX, e.clientY);
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !hasModifier) {
        chart.dispatch({ kind: "panBy", dx: -e.deltaX, dy: 0 });
        return;
      }
      const clampedDelta = Math.max(-180, Math.min(180, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.0022);
      chart.dispatch({ kind: "zoomAt", x: pos.x, factor });
    },
    { passive: false, signal },
  );

  // ---------- Touch (1-finger pan vs scroll, long-press inspect, 2-finger pinch & ruler, double-tap) ----------
  type TouchMode = "none" | "undecided" | "pan" | "scroll" | "scalePrice" | "inspect" | "pinch" | "ruler";
  let touchMode: TouchMode = "none";
  let touchStartX = 0;
  let touchStartY = 0;
  let touchLastX = 0;
  let touchLastY = 0;
  let touchLastTimeMs = 0;
  let touchVx = 0;
  let touchMoved = false;
  let pinchLastDist = 0;
  let pinchStartDist = 0;
  let longPressCancel: (() => void) | null = null;
  let twoFingerRulerCancel: (() => void) | null = null;
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;

  function cancelTouchTimers(): void {
    if (longPressCancel !== null) {
      longPressCancel();
      longPressCancel = null;
    }
    if (twoFingerRulerCancel !== null) {
      twoFingerRulerCancel();
      twoFingerRulerCancel = null;
    }
  }

  function touchDist(a: Touch, b: Touch): number {
    const dx = a.clientX - b.clientX;
    const dy = a.clientY - b.clientY;
    return Math.hypot(dx, dy);
  }

  target.addEventListener(
    "touchstart",
    (e: TouchEvent) => {
      cancelTouchTimers();
      chart.dispatch({ kind: "stopMotion" });

      if (e.touches.length === 1) {
        const t = e.touches[0]!;
        const pos = toLocal(t.clientX, t.clientY);
        const layout = chart.layout();
        touchStartX = pos.x;
        touchStartY = pos.y;
        touchLastX = pos.x;
        touchLastY = pos.y;
        touchLastTimeMs = e.timeStamp;
        touchVx = 0;
        touchMoved = false;

        if (inPriceAxis(pos.x, layout)) {
          touchMode = "scalePrice";
          e.preventDefault();
        } else {
          touchMode = "undecided";
          longPressCancel = scheduler.setTimer(LONG_PRESS_MS, () => {
            longPressCancel = null;
            if (touchMode === "undecided" && !touchMoved) {
              touchMode = "inspect";
              chart.dispatch({ kind: "hover", x: touchLastX, y: touchLastY });
            }
          });
        }
      } else if (e.touches.length >= 2) {
        const t0 = e.touches[0]!;
        const t1 = e.touches[1]!;
        const p0 = toLocal(t0.clientX, t0.clientY);
        const p1 = toLocal(t1.clientX, t1.clientY);
        pinchStartDist = touchDist(t0, t1);
        pinchLastDist = pinchStartDist;
        touchMode = "pinch";
        e.preventDefault();

        twoFingerRulerCancel = scheduler.setTimer(LONG_PRESS_MS, () => {
          twoFingerRulerCancel = null;
          if (touchMode === "pinch" && Math.abs(pinchLastDist - pinchStartDist) < 10) {
            touchMode = "ruler";
            chart.startRuler(p0.x, p0.y);
            chart.updateRuler(p1.x, p1.y);
          }
        });
      }
    },
    { passive: false, signal },
  );

  target.addEventListener(
    "touchmove",
    (e: TouchEvent) => {
      if (e.touches.length === 1 && touchMode !== "pinch" && touchMode !== "ruler") {
        const t = e.touches[0]!;
        const pos = toLocal(t.clientX, t.clientY);
        const dx = pos.x - touchLastX;
        const dy = pos.y - touchLastY;
        const totalDx = pos.x - touchStartX;
        const totalDy = pos.y - touchStartY;

        if (Math.hypot(totalDx, totalDy) > TOUCH_SLOP_PX) {
          touchMoved = true;
        }

        if (touchMode === "undecided") {
          const scrollMode = cfg.getTouchScrollMode();
          if (Math.abs(totalDx) > TOUCH_SLOP_PX && (scrollMode === "none" || Math.abs(totalDx) >= Math.abs(totalDy))) {
            touchMode = "pan";
            cancelTouchTimers();
          } else if (Math.abs(totalDy) > TOUCH_SLOP_PX && scrollMode === "vertical") {
            touchMode = "scroll";
            cancelTouchTimers();
            return;
          }
        }

        if (touchMode === "scroll") {
          return;
        }

        const dt = Math.max(1, e.timeStamp - touchLastTimeMs);
        touchVx = dx / dt;
        touchLastTimeMs = e.timeStamp;
        touchLastX = pos.x;
        touchLastY = pos.y;

        if (touchMode === "inspect") {
          e.preventDefault();
          chart.dispatch({ kind: "hover", x: pos.x, y: pos.y });
        } else if (touchMode === "scalePrice") {
          e.preventDefault();
          if (dy !== 0) chart.dispatch({ kind: "scalePrice", factor: Math.exp(dy * 0.006) });
        } else if (touchMode === "pan") {
          e.preventDefault();
          chart.dispatch({ kind: "panBy", dx, dy });
        }
      } else if (e.touches.length >= 2) {
        const t0 = e.touches[0]!;
        const t1 = e.touches[1]!;
        const p0 = toLocal(t0.clientX, t0.clientY);
        const p1 = toLocal(t1.clientX, t1.clientY);
        const dist = touchDist(t0, t1);
        e.preventDefault();

        if (touchMode === "ruler") {
          chart.updateRuler(p1.x, p1.y);
          return;
        }

        if (Math.abs(dist - pinchStartDist) > 10 && twoFingerRulerCancel !== null) {
          twoFingerRulerCancel();
          twoFingerRulerCancel = null;
        }

        if (pinchLastDist > 1 && dist > 1) {
          const factor = dist / pinchLastDist;
          const midX = (p0.x + p1.x) * 0.5;
          chart.dispatch({ kind: "zoomAt", x: midX, factor });
        }
        pinchLastDist = dist;
      }
    },
    { passive: false, signal },
  );

  function finishTouch(e: TouchEvent): void {
    cancelTouchTimers();
    if (e.touches.length > 0) return;

    const prevMode = touchMode;
    touchMode = "none";

    if (prevMode === "ruler") {
      chart.finishRuler();
    } else if (prevMode === "pan" && touchMoved) {
      if (e.timeStamp - touchLastTimeMs < 80 && Math.abs(touchVx) > 0.08) {
        chart.dispatch({ kind: "fling", vx: touchVx });
      }
    } else if (prevMode === "undecided" && !touchMoved) {
      const now = e.timeStamp;
      if (
        now - lastTapAt <= DOUBLE_TAP_MS &&
        Math.hypot(touchStartX - lastTapX, touchStartY - lastTapY) <= DOUBLE_TAP_DIST_PX
      ) {
        lastTapAt = 0;
        chart.clearRuler();
        chart.dispatch({ kind: "resetPrice" });
        chart.fitAll();
      } else {
        lastTapAt = now;
        lastTapX = touchStartX;
        lastTapY = touchStartY;
      }
    }
  }

  target.addEventListener("touchend", finishTouch, { signal });
  target.addEventListener("touchcancel", finishTouch, { signal });

  // ---------- Keyboard ----------
  target.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      const plotW = Math.max(1, chart.layout().plot.w);
      switch (e.key) {
        case "ArrowLeft":
          e.preventDefault();
          chart.dispatch({ kind: "panBy", dx: 48, dy: 0 });
          break;
        case "ArrowRight":
          e.preventDefault();
          chart.dispatch({ kind: "panBy", dx: -48, dy: 0 });
          break;
        case "+":
        case "=":
          e.preventDefault();
          chart.dispatch({ kind: "zoomAt", x: plotW * 0.5, factor: 1.2 });
          break;
        case "-":
        case "_":
          e.preventDefault();
          chart.dispatch({ kind: "zoomAt", x: plotW * 0.5, factor: 1 / 1.2 });
          break;
        case "Home":
          e.preventDefault();
          chart.fitAll();
          break;
        case "End":
          e.preventDefault();
          chart.goLive();
          break;
        case "Escape":
          chart.clearRuler();
          chart.dispatch({ kind: "hoverEnd" });
          break;
        default:
          break;
      }
    },
    { signal },
  );
}
