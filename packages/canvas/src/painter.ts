/**
 * DPR-aware Canvas2D display-list painter (WS5, ADR 0001).
 *
 * Pure translation from core `Primitive[]` into Canvas2D calls:
 *   - Crisp half-device-pixel alignment (`snapToDeviceHalfPixel`) for hairlines & wicks
 *   - Backing store sizing strictly coupled to same-frame paint (never blank on resize)
 *   - Hollow-up and solid candle rendering with minimal Canvas2D state switches
 */
import { type Primitive, snapToDeviceHalfPixel } from "@tape-b-bars/core";

export function syncCanvasBackingStore(
  canvas: HTMLCanvasElement,
  cssWidth: number,
  cssHeight: number,
  dpr: number,
): boolean {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const targetW = Math.max(1, Math.round(cssWidth * safeDpr));
  const targetH = Math.max(1, Math.round(cssHeight * safeDpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
    return true;
  }
  return false;
}

function drawCandles(
  ctx: CanvasRenderingContext2D,
  p: Extract<Primitive, { op: "candles" }>,
  dpr: number,
): void {
  const count = p.x.length;
  if (count === 0) return;

  const pxUnit = 1 / dpr;
  const hollow = p.hollowUp === true;
  const halfBody = p.bodyWidth * 0.5;
  const bodyStrokeW = Math.max(1, Math.min(1.5, p.bodyWidth * 0.25));

  // `open`/`close` are y pixels and y grows downward: a rising candle closes ABOVE its open (c <= o).
  // Pass 1: Up wicks
  ctx.beginPath();
  ctx.strokeStyle = p.wickUp;
  ctx.lineWidth = pxUnit >= 1 ? 1 : 1;
  for (let i = 0; i < count; i++) {
    const o = p.open[i]!;
    const c = p.close[i]!;
    if (c > o) continue;
    const wx = snapToDeviceHalfPixel(p.x[i]!, dpr);
    const h = p.high[i]!;
    const l = p.low[i]!;
    if (hollow) {
      const top = Math.min(o, c);
      const bot = Math.max(o, c);
      if (h < top) {
        ctx.moveTo(wx, h);
        ctx.lineTo(wx, top);
      }
      if (l > bot) {
        ctx.moveTo(wx, bot);
        ctx.lineTo(wx, l);
      }
    } else {
      ctx.moveTo(wx, h);
      ctx.lineTo(wx, l);
    }
  }
  ctx.stroke();

  // Pass 2: Down wicks
  ctx.beginPath();
  ctx.strokeStyle = p.wickDown;
  ctx.lineWidth = 1;
  for (let i = 0; i < count; i++) {
    const o = p.open[i]!;
    const c = p.close[i]!;
    if (c <= o) continue;
    const wx = snapToDeviceHalfPixel(p.x[i]!, dpr);
    ctx.moveTo(wx, p.high[i]!);
    ctx.lineTo(wx, p.low[i]!);
  }
  ctx.stroke();

  // Pass 3: Up bodies (solid fill or hollow outline)
  if (hollow) {
    ctx.beginPath();
    ctx.strokeStyle = p.up;
    ctx.lineWidth = bodyStrokeW;
    for (let i = 0; i < count; i++) {
      const o = p.open[i]!;
      const c = p.close[i]!;
      if (c > o) continue;
      const cx = p.x[i]!;
      const bx = Math.round((cx - halfBody) * dpr) / dpr;
      const bw = Math.max(pxUnit, Math.round(p.bodyWidth * dpr) / dpr);
      const top = Math.min(o, c);
      const bh = Math.max(1, Math.abs(c - o));
      const inset = bodyStrokeW * 0.5;
      if (bw > bodyStrokeW && bh > bodyStrokeW) {
        ctx.rect(bx + inset, top + inset, bw - bodyStrokeW, bh - bodyStrokeW);
      } else {
        ctx.rect(bx, top, bw, bh);
      }
    }
    ctx.stroke();
  } else {
    ctx.fillStyle = p.up;
    for (let i = 0; i < count; i++) {
      const o = p.open[i]!;
      const c = p.close[i]!;
      if (c > o) continue;
      const cx = p.x[i]!;
      const bx = Math.round((cx - halfBody) * dpr) / dpr;
      const bw = Math.max(pxUnit, Math.round(p.bodyWidth * dpr) / dpr);
      const top = Math.min(o, c);
      const bh = Math.max(1, Math.abs(c - o));
      ctx.fillRect(bx, top, bw, bh);
    }
  }

  // Pass 4: Down bodies
  ctx.fillStyle = p.down;
  for (let i = 0; i < count; i++) {
    const o = p.open[i]!;
    const c = p.close[i]!;
    if (c <= o) continue;
    const cx = p.x[i]!;
    const bx = Math.round((cx - halfBody) * dpr) / dpr;
    const bw = Math.max(pxUnit, Math.round(p.bodyWidth * dpr) / dpr);
    const top = Math.min(o, c);
    const bh = Math.max(1, Math.abs(c - o));
    ctx.fillRect(bx, top, bw, bh);
  }
}

export function paintLayer(
  ctx: CanvasRenderingContext2D,
  primitives: readonly Primitive[],
  dpr: number,
  cssWidth: number,
  cssHeight: number,
): void {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  let clipDepth = 0;
  for (let i = 0; i < primitives.length; i++) {
    const p = primitives[i]!;
    switch (p.op) {
      case "clip": {
        ctx.save();
        clipDepth++;
        ctx.beginPath();
        ctx.rect(p.x, p.y, p.w, p.h);
        ctx.clip();
        break;
      }

      case "unclip": {
        if (clipDepth > 0) {
          clipDepth--;
          ctx.restore();
        }
        break;
      }

      case "rect": {
        ctx.fillStyle = p.fill;
        ctx.fillRect(p.x, p.y, p.w, p.h);
        break;
      }

      case "line": {
        ctx.save();
        ctx.strokeStyle = p.stroke;
        ctx.lineWidth = p.width;
        if (p.dash && p.dash.length > 0) {
          ctx.setLineDash([...p.dash]);
        }
        const snap = p.width <= 1.25;
        const x1 = snap && p.x1 === p.x2 ? snapToDeviceHalfPixel(p.x1, safeDpr) : p.x1;
        const x2 = snap && p.x1 === p.x2 ? x1 : p.x2;
        const y1 = snap && p.y1 === p.y2 ? snapToDeviceHalfPixel(p.y1, safeDpr) : p.y1;
        const y2 = snap && p.y1 === p.y2 ? y1 : p.y2;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();
        break;
      }

      case "polyline": {
        if (p.points.length < 4) break;
        ctx.save();
        ctx.strokeStyle = p.stroke;
        ctx.lineWidth = p.width;
        ctx.lineJoin = "round";
        if (p.dash !== undefined && p.dash.length > 0) ctx.setLineDash(p.dash as number[]);
        ctx.beginPath();
        ctx.moveTo(p.points[0]!, p.points[1]!);
        for (let k = 2; k < p.points.length - 1; k += 2) {
          ctx.lineTo(p.points[k]!, p.points[k + 1]!);
        }
        ctx.stroke();
        ctx.restore();
        break;
      }

      case "area": {
        if (p.upper.length < 4 || p.lower.length < 4) break;
        if (p.fadeTo !== undefined) {
          const x0 = Math.min(p.upper[0]!, p.lower[0]!);
          const x1 = Math.max(p.upper[p.upper.length - 2]!, p.lower[p.lower.length - 2]!);
          if (x1 > x0) {
            const g = ctx.createLinearGradient(x0, 0, x1, 0);
            g.addColorStop(0, p.fill);
            g.addColorStop(1, p.fadeTo);
            ctx.fillStyle = g;
          } else ctx.fillStyle = p.fill;
        } else ctx.fillStyle = p.fill;
        ctx.beginPath();
        ctx.moveTo(p.upper[0]!, p.upper[1]!);
        for (let k = 2; k < p.upper.length - 1; k += 2) {
          ctx.lineTo(p.upper[k]!, p.upper[k + 1]!);
        }
        for (let k = p.lower.length - 2; k >= 0; k -= 2) {
          ctx.lineTo(p.lower[k]!, p.lower[k + 1]!);
        }
        ctx.closePath();
        ctx.fill();
        break;
      }

      case "candles": {
        drawCandles(ctx, p, safeDpr);
        break;
      }

      case "hatch": {
        const spacing = Math.max(3, p.spacing);
        ctx.save();
        ctx.beginPath();
        ctx.rect(p.x, p.y, p.w, p.h);
        ctx.clip();
        ctx.strokeStyle = p.stroke;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let d = -p.h; d < p.w + p.h; d += spacing) {
          const sx = snapToDeviceHalfPixel(p.x + d, safeDpr);
          ctx.moveTo(sx, p.y + p.h);
          ctx.lineTo(sx + p.h, p.y);
        }
        ctx.stroke();
        ctx.restore();
        break;
      }

      case "text": {
        ctx.font = `${p.font.weight} ${p.font.size}px ${p.font.family}`;
        ctx.textAlign = p.align;
        ctx.textBaseline = p.baseline;
        if (p.background !== undefined) {
          const textW = ctx.measureText(p.text).width;
          const padX = 5;
          const padY = 2;
          const boxW = textW + padX * 2;
          const boxH = p.font.size + padY * 2;
          let boxX = p.x - padX;
          if (p.align === "center") boxX = p.x - boxW * 0.5;
          else if (p.align === "right") boxX = p.x - textW - padX;

          let boxY = p.y - padY;
          if (p.baseline === "middle") boxY = p.y - boxH * 0.5;
          else if (p.baseline === "bottom") boxY = p.y - boxH + padY;

          ctx.fillStyle = p.background;
          ctx.fillRect(boxX, boxY, boxW, boxH);
        }
        ctx.fillStyle = p.fill;
        ctx.fillText(p.text, p.x, p.y);
        break;
      }
    }
  }

  while (clipDepth > 0) {
    clipDepth--;
    ctx.restore();
  }
}
