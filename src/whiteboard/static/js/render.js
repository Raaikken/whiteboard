// Canvas rendering (docs/design/06-client-canvas.md).
// Two layers: `base` holds committed objects; `overlay` holds local previews and cursors.
// Both redraw on the next animation frame after being marked dirty.

import { drawCard } from "./mqtt-card.js";
import { findConflicts } from "./mqtt-model.js";
import { TEXT_LINE_HEIGHT, drawShape, textFont } from "./shapes.js";
import { bbox, intersects } from "./state.js";

export { drawShape, textFont };

const GRID = 50; // board units between grid dots

export class Renderer {
  constructor(base, overlay, view, state) {
    this.base = base;
    this.overlay = overlay;
    this.view = view;
    this.state = state;
    this.hidden = new Set(); // op_ids drawn by a local preview instead
    this.hiddenLabels = new Set(); // op_ids whose label is being edited
    this.overlayLayers = []; // {drawBoard?(ctx), drawScreen?(ctx)}
    this.baseDirty = true;
    this.overlayDirty = true;
    this.onFrame = null;
    this.resize();
    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  get width() {
    return this.base.clientWidth;
  }

  get height() {
    return this.base.clientHeight;
  }

  resize() {
    this.dpr = window.devicePixelRatio || 1;
    for (const canvas of [this.base, this.overlay]) {
      canvas.width = Math.round(canvas.clientWidth * this.dpr);
      canvas.height = Math.round(canvas.clientHeight * this.dpr);
    }
    this.invalidate();
  }

  invalidate() {
    this.baseDirty = true;
    this.overlayDirty = true;
  }

  invalidateOverlay() {
    this.overlayDirty = true;
  }

  loop() {
    if (this.baseDirty) this.drawBase();
    if (this.overlayDirty) this.drawOverlay();
    this.baseDirty = false;
    this.overlayDirty = false;
    if (this.onFrame) this.onFrame();
    requestAnimationFrame(this.loop);
  }

  applyBoardTransform(ctx) {
    const { scale, x, y } = this.view;
    const d = this.dpr;
    ctx.setTransform(d * scale, 0, 0, d * scale, d * x, d * y);
  }

  drawBase() {
    const ctx = this.base.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.base.width, this.base.height);
    this.drawGrid(ctx);
    this.applyBoardTransform(ctx);
    const visible = this.view.visibleRect(this.width, this.height);
    const conflicts = cardConflicts(this.state.objects);
    const scale = this.view.scale;
    for (const obj of this.state.objects.values()) {
      if (this.hidden.has(obj.op_id)) continue;
      if (!intersects(bbox(obj), visible)) continue;
      drawObject(ctx, obj, {
        noLabel: this.hiddenLabels.has(obj.op_id),
        scale,
        conflict: conflicts.has(obj.op_id),
      });
    }
  }

  drawGrid(ctx) {
    const { scale, x, y } = this.view;
    const step = GRID * scale;
    if (step < 12) return;
    const d = this.dpr;
    ctx.fillStyle = "#ced4da";
    const r = Math.max(1, Math.min(1.5, scale)) * d;
    const startX = (((x % step) + step) % step) * d;
    const startY = (((y % step) + step) % step) * d;
    for (let sx = startX; sx < this.base.width; sx += step * d) {
      for (let sy = startY; sy < this.base.height; sy += step * d) {
        ctx.fillRect(sx - r / 2, sy - r / 2, r, r);
      }
    }
  }

  drawOverlay() {
    const ctx = this.overlay.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    for (const layer of this.overlayLayers) {
      if (layer.drawBoard) {
        ctx.save();
        this.applyBoardTransform(ctx);
        layer.drawBoard(ctx);
        ctx.restore();
      }
      if (layer.drawScreen) {
        ctx.save();
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        layer.drawScreen(ctx, this.view);
        ctx.restore();
      }
    }
  }
}

/** MQTT cards in conflict with another card on the same topic: Map op_id → [{op_id, diffs}]. */
export function cardConflicts(objects) {
  const cards = [];
  for (const obj of objects.values()) if (obj.type === "mqtt") cards.push(obj);
  return cards.length > 1 ? findConflicts(cards) : new Map();
}

/** Draw one object in board coordinates. Shared with PNG export. */
export function drawObject(ctx, obj, opts) {
  if (obj.type === "stroke") drawStroke(ctx, obj.points, obj.color, obj.width);
  else if (obj.type === "shape") drawShape(ctx, obj, opts);
  else if (obj.type === "mqtt") drawCard(ctx, obj, opts);
  else if (obj.type === "text") drawText(ctx, obj);
}

export function drawText(ctx, obj) {
  ctx.fillStyle = obj.color;
  ctx.font = textFont(obj.size);
  ctx.textBaseline = "top";
  const lines = obj.text.split("\n");
  let widest = 0;
  lines.forEach((line, i) => {
    ctx.fillText(line, obj.x, obj.y + i * obj.size * TEXT_LINE_HEIGHT);
    widest = Math.max(widest, ctx.measureText(line).width);
  });
  if (obj._textWidth !== widest) {
    // Measured width replaces the estimate used for hit testing and culling.
    obj._textWidth = widest;
    delete obj._bbox;
  }
}

/** A smoothed polyline: quadratic curves through segment midpoints. */
export function drawStroke(ctx, points, color, width) {
  if (points.length === 0) return;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const [x0, y0] = points[0];
  if (points.length === 1) {
    ctx.beginPath();
    ctx.arc(x0, y0, width / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [nx, ny] = points[i + 1];
    ctx.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
  }
  const [lx, ly] = points[points.length - 1];
  ctx.lineTo(lx, ly);
  ctx.stroke();
}
