import { describe, expect, it } from "vitest";
import { DARK_THEME, type Primitive, snapToDeviceHalfPixel } from "@tape-b-bars/core";
import { paintLayer, syncCanvasBackingStore } from "../src/painter.js";

function createMockCtx() {
  const ops: string[] = [];
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left" as CanvasTextAlign,
    textBaseline: "top" as CanvasTextBaseline,
    setTransform: (...args: number[]) => ops.push(`setTransform(${args.join(",")})`),
    clearRect: (...args: number[]) => ops.push(`clearRect(${args.join(",")})`),
    save: () => ops.push("save"),
    restore: () => ops.push("restore"),
    beginPath: () => ops.push("beginPath"),
    closePath: () => ops.push("closePath"),
    rect: (...args: number[]) => ops.push(`rect(${args.join(",")})`),
    clip: () => ops.push("clip"),
    fillRect: (...args: number[]) => ops.push(`fillRect(${args.join(",")})`),
    moveTo: (...args: number[]) => ops.push(`moveTo(${args.join(",")})`),
    lineTo: (...args: number[]) => ops.push(`lineTo(${args.join(",")})`),
    stroke: () => ops.push("stroke"),
    fill: () => ops.push("fill"),
    setLineDash: (d: number[]) => ops.push(`setLineDash(${d.join(",")})`),
    measureText: (t: string) => ({ width: t.length * 6.6 }),
    fillText: (t: string, x: number, y: number) => ops.push(`fillText(${t},${x},${y})`),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops };
}

describe("Canvas2D painter & backing store (WS5)", () => {
  it("snaps 1px lines and wicks to device half-pixels at DPR 1 and DPR 2", () => {
    expect(snapToDeviceHalfPixel(10, 1)).toBe(10.5);
    expect(snapToDeviceHalfPixel(10.2, 1)).toBe(10.5);
    expect(snapToDeviceHalfPixel(10.2, 2)).toBe(10.25);
    expect(snapToDeviceHalfPixel(10.7, 2)).toBe(10.75);
  });

  it("syncCanvasBackingStore updates backing dims only when changed", () => {
    const mockCanvas = { width: 0, height: 0 } as unknown as HTMLCanvasElement;
    expect(syncCanvasBackingStore(mockCanvas, 360, 240, 2)).toBe(true);
    expect(mockCanvas.width).toBe(720);
    expect(mockCanvas.height).toBe(480);
    expect(syncCanvasBackingStore(mockCanvas, 360, 240, 2)).toBe(false);
  });

  it("paints every Primitive op cleanly including hollow-up candles", () => {
    const { ctx, ops } = createMockCtx();
    const primitives: Primitive[] = [
      { op: "rect", x: 0, y: 0, w: 400, h: 300, fill: DARK_THEME.background },
      { op: "clip", x: 0, y: 0, w: 340, h: 276 },
      { op: "line", x1: 10, y1: 50, x2: 200, y2: 50, stroke: DARK_THEME.grid, width: 1, dash: [4, 4] },
      { op: "hatch", x: 20, y: 0, w: 20, h: 276, stroke: DARK_THEME.warning, spacing: 6 },
      {
        op: "polyline",
        points: new Float64Array([10, 100, 40, 80, 70, 90]),
        stroke: DARK_THEME.accent,
        width: 1.5,
      },
      {
        op: "area",
        upper: new Float64Array([10, 80, 70, 70]),
        lower: new Float64Array([10, 120, 70, 110]),
        fill: DARK_THEME.grid,
      },
      {
        op: "candles",
        x: new Float64Array([30, 50]),
        open: new Float64Array([120, 90]),
        high: new Float64Array([85, 80]),
        low: new Float64Array([135, 130]),
        close: new Float64Array([95, 115]),
        bodyWidth: 7,
        up: DARK_THEME.up,
        down: DARK_THEME.down,
        wickUp: DARK_THEME.upWick,
        wickDown: DARK_THEME.downWick,
        hollowUp: true,
      },
      { op: "unclip" },
      {
        op: "text",
        x: 344,
        y: 50,
        text: "94,250.00",
        fill: DARK_THEME.background,
        font: DARK_THEME.fonts.numeric,
        align: "left",
        baseline: "middle",
        background: DARK_THEME.accent,
      },
    ];

    paintLayer(ctx, primitives, 2, 400, 300);
    expect(ops[0]).toBe("setTransform(2,0,0,2,0,0)");
    expect(ops[1]).toBe("clearRect(0,0,400,300)");
    expect(ops).toContain("setLineDash(4,4)");
    expect(ops).toContain("fillText(94,250.00,344,50)");
    expect(ops.filter((o) => o === "save").length).toBe(ops.filter((o) => o === "restore").length);
  });
});

describe("candle colours (blue rises, violet falls)", () => {
  it("fills a rising candle with the up colour and a falling one with the down colour", () => {
    const fills: string[] = [];
    const { ctx } = createMockCtx();
    (ctx as unknown as { fillRect: (...a: number[]) => void }).fillRect = (x: number) =>
      fills.push(`${String(ctx.fillStyle)}@${x < 45 ? "rising" : "falling"}`);
    // y pixels grow downward: candle 0 rises (close y 80 above open y 120), candle 1 falls.
    const candles: Primitive = {
      op: "candles",
      x: new Float64Array([30, 60]),
      open: new Float64Array([120, 80]),
      high: new Float64Array([70, 70]),
      low: new Float64Array([130, 130]),
      close: new Float64Array([80, 120]),
      bodyWidth: 8,
      up: DARK_THEME.up,
      down: DARK_THEME.down,
      wickUp: DARK_THEME.upWick,
      wickDown: DARK_THEME.downWick,
    };
    paintLayer(ctx, [candles], 1, 200, 200);
    expect(fills.sort()).toEqual([`${DARK_THEME.up}@rising`, `${DARK_THEME.down}@falling`].sort());
  });
});
