// Shapes (docs/design/13-shapes-and-labels.md): drag to size, previewed locally, sent once on release.

import { drawShape, isBox, labelSize } from "../shapes.js";
import { errorText, toast } from "../ui.js";
import { drawAttachHint, snapAt, withEnds } from "./attach.js";

const MIN_SIZE_PX = 3;
const round2 = (v) => Math.round(v * 100) / 100;

/** A light tint of `color` for shape fills: 75% of the way to white. */
export function tint(color) {
  const n = Number.parseInt(color.slice(1), 16);
  const mix = (c) => Math.round(c + (255 - c) * 0.75);
  const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(mix);
  return `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

export class ShapeTool {
  constructor(app, kind) {
    this.app = app;
    this.kind = kind;
    this.cursor = "crosshair";
    this.preview = null;
    this.hint = null; // the shape a line end would attach to
    if (this.isLine) {
      app.renderer.overlayLayers.push({
        drawBoard: (ctx) => {
          if (app.tools.name === kind && !this.preview) drawAttachHint(ctx, app.view.scale, this.hint);
        },
      });
    }
  }

  deactivate() {
    this.hint = null;
    this.app.renderer.invalidateOverlay();
  }

  get isLine() {
    return !isBox(this.kind);
  }

  /** Lines: show which shape the start would attach to (Alt: none). */
  hover(e, [x, y]) {
    if (!this.isLine) return;
    const hint = snapAt(this.app, x, y, { free: e.altKey });
    if (hint?.target !== this.hint?.target || hint?.anchor.fx !== this.hint?.anchor.fx || hint?.anchor.fy !== this.hint?.anchor.fy) {
      this.hint = hint;
      this.app.renderer.invalidateOverlay();
    }
  }

  down(e, [x, y]) {
    const { app } = this;
    const { style } = app;
    const tool = this;
    const start = this.isLine ? snapAt(app, x, y, { free: e.altKey }) : null;
    this.hint = null;
    this.preview = {
      kind: this.kind,
      x1: x,
      y1: y,
      x2: x,
      y2: y,
      color: style.color,
      width: style.width,
      fill: style.fill && isBox(this.kind) ? tint(style.color) : null,
      label: "",
      label_size: labelSize(style.width),
      start: start?.anchor ?? null,
      end: null,
      draw(ctx) {
        const { draw, ...shape } = this;
        drawShape(ctx, tool.isLine ? withEnds(app, shape) : shape);
        drawAttachHint(ctx, app.view.scale, tool.hint);
      },
    };
    this.app.tools.local.add(this.preview);
  }

  move(e, [x, y]) {
    const p = this.preview;
    if (!p) return;
    [p.x2, p.y2] = [x, y];
    if (e.shiftKey) this.constrain(p);
    if (this.isLine) {
      this.hint = snapAt(this.app, x, y, { free: e.altKey, other: p.start?.op_id });
      p.end = this.hint?.anchor ?? null;
    }
    this.app.renderer.invalidateOverlay();
  }

  /** Shift: squares and circles, or lines snapped to 45°. */
  constrain(p) {
    const dx = p.x2 - p.x1;
    const dy = p.y2 - p.y1;
    if (isBox(p.kind)) {
      const size = Math.max(Math.abs(dx), Math.abs(dy));
      p.x2 = p.x1 + Math.sign(dx || 1) * size;
      p.y2 = p.y1 + Math.sign(dy || 1) * size;
    } else {
      const step = Math.PI / 4;
      const angle = Math.round(Math.atan2(dy, dx) / step) * step;
      const len = Math.hypot(dx, dy);
      p.x2 = p.x1 + Math.cos(angle) * len;
      p.y2 = p.y1 + Math.sin(angle) * len;
    }
  }

  async up(e, pos) {
    if (pos) this.move(e, pos);
    const p = this.preview;
    this.preview = null;
    this.hint = null;
    if (!p) return;
    const { app } = this;
    const scale = app.view.scale;
    if (Math.abs(p.x2 - p.x1) * scale < MIN_SIZE_PX && Math.abs(p.y2 - p.y1) * scale < MIN_SIZE_PX) {
      app.tools.local.delete(p);
      app.renderer.invalidateOverlay();
      return;
    }
    const ack = await app.net.request("shape", {
      kind: p.kind,
      x1: round2(p.x1),
      y1: round2(p.y1),
      x2: round2(p.x2),
      y2: round2(p.y2),
      color: p.color,
      width: p.width,
      fill: p.fill,
      label_size: p.label_size,
      ...(this.isLine && { start: p.start, end: p.end }),
    });
    if (ack.error) toast(errorText(ack));
    else app.history.create([ack.op_id]);
    // The committed copy has already arrived through the stream.
    app.tools.local.delete(p);
    app.renderer.invalidate();
  }

  cancel() {
    if (this.preview) this.app.tools.local.delete(this.preview);
    this.preview = null;
    this.hint = null;
    this.app.renderer.invalidateOverlay();
  }
}
