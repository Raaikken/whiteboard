// Pointer input and tools (docs/design/06-client-canvas.md).

import { drawStroke } from "./render.js";
import { errorText, toast } from "./ui.js";

export const MAX_POINTS_PER_BATCH = 256;
export const MAX_POINTS_PER_STROKE = 10_000;
const BATCH_MS = 40;
const MIN_STEP_PX = 0.5;

const round2 = (v) => Math.round(v * 100) / 100;

/**
 * A stroke being drawn locally. Drawn in the overlay from local points; the committed
 * copy (built from the server's stream) stays hidden until the stroke has ended.
 */
class LocalStroke {
  constructor(app, color, width, point, gesture) {
    this.app = app;
    this.gesture = gesture;
    gesture.pending++;
    this.color = color;
    this.width = width;
    this.points = [point];
    this.pending = [point];
    this.opId = null;
    this.ended = false;
    this.aborted = false;
    this.start();
  }

  async start() {
    const batch = this.pending.splice(0, MAX_POINTS_PER_BATCH);
    const ack = await this.app.net.request("stroke", {
      phase: "start",
      color: this.color,
      width: this.width,
      points: batch,
    });
    if (ack.error) return this.abort(ack);
    this.opId = ack.op_id;
    this.app.renderer.hidden.add(this.opId);
    this.flush();
    if (this.ended) this.end();
  }

  add(point) {
    this.points.push(point);
    this.pending.push(point);
  }

  flush() {
    if (this.opId === null || this.aborted) return;
    while (this.pending.length) {
      const points = this.pending.splice(0, MAX_POINTS_PER_BATCH);
      this.app.net
        .request("stroke", { phase: "append", op_id: this.opId, points })
        .then((ack) => ack.error && this.abort(ack));
    }
  }

  async end() {
    this.ended = true;
    if (this.opId === null || this.aborted) return;
    this.flush();
    const ack = await this.app.net.request("stroke", { phase: "end", op_id: this.opId });
    if (ack.error && ack.error !== "unknown_object") toast(errorText(ack));
    this.finish();
  }

  abort(err) {
    if (this.aborted) return;
    this.aborted = true;
    toast(errorText(err));
    this.finish();
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    const g = this.gesture;
    if (this.opId !== null) g.ids.push(this.opId);
    g.pending--;
    g.done();
    this.app.tools.local.delete(this);
    if (this.opId !== null) this.app.renderer.hidden.delete(this.opId);
    this.app.renderer.invalidate();
  }

  draw(ctx) {
    drawStroke(ctx, this.points, this.color, this.width);
  }
}

class PenTool {
  constructor(app) {
    this.app = app;
    this.cursor = "crosshair";
    this.stroke = null;
    this.last = null;
  }

  down(e, [x, y]) {
    const { app } = this;
    const point = [round2(x), round2(y)];
    this.gesture = strokeGesture(app);
    this.stroke = new LocalStroke(app, app.style.color, app.style.width, point, this.gesture);
    app.tools.local.add(this.stroke);
    this.last = point;
    this.timer = setInterval(() => this.stroke?.flush(), BATCH_MS);
    app.renderer.invalidateOverlay();
  }

  move(e, [x, y]) {
    const stroke = this.stroke;
    if (!stroke) return;
    const minStep = MIN_STEP_PX / this.app.view.scale;
    if (Math.hypot(x - this.last[0], y - this.last[1]) < minStep) return;
    const point = [round2(x), round2(y)];
    if (stroke.points.length >= MAX_POINTS_PER_STROKE) {
      // Continue seamlessly in a new stroke (docs/design/02-protocol.md).
      stroke.end();
      this.stroke = new LocalStroke(this.app, stroke.color, stroke.width, this.last, this.gesture);
      this.app.tools.local.add(this.stroke);
    }
    this.stroke.add(point);
    this.last = point;
    this.app.renderer.invalidateOverlay();
  }

  up(e, pos) {
    clearInterval(this.timer);
    // The release position is the final point: the last move may have been coalesced into it.
    if (pos && this.stroke) this.move(e, pos);
    this.stroke?.end();
    this.stroke = null;
    this.gesture?.close();
    this.gesture = null;
  }
}

/** The strokes of one pen gesture: recorded as one undo entry once all of them have ended. */
function strokeGesture(app) {
  return {
    ids: [],
    pending: 0,
    closed: false,
    close() {
      this.closed = true;
      this.done();
    },
    done() {
      if (this.closed && this.pending === 0 && !this.recorded) {
        this.recorded = true;
        app.history.create(this.ids);
      }
    },
  };
}

/** Dispatches pointer events to the active tool, plus pan and pinch-zoom for every tool. */
export class Tools {
  constructor(app, canvas) {
    this.app = app;
    this.canvas = canvas;
    this.local = new Set(); // in-progress local items with draw(ctx)
    this.tools = { pen: new PenTool(app) };
    this.name = "pen";
    this.pointers = new Map(); // active pointerId → [sx, sy]
    this.mode = null; // "tool" | "pan" | "pinch"
    this.spaceHeld = false;
    this.listeners = [];

    canvas.addEventListener("pointerdown", (e) => this.onDown(e));
    canvas.addEventListener("pointermove", (e) => this.onMove(e));
    canvas.addEventListener("pointerup", (e) => this.onUp(e));
    canvas.addEventListener("pointercancel", (e) => this.onUp(e));
    canvas.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    app.renderer.overlayLayers.push({
      drawBoard: (ctx) => {
        for (const item of this.local) item.draw(ctx);
      },
    });
  }

  /** A pointer gesture (drawing, dragging, panning) is in progress. */
  get busy() {
    return this.mode !== null;
  }

  register(name, tool) {
    this.tools[name] = tool;
  }

  get active() {
    return this.tools[this.name];
  }

  select(name) {
    if (!this.tools[name] && name !== "pan") return;
    this.active?.deactivate?.();
    this.name = name;
    this.updateCursor();
    for (const fn of this.listeners) fn(name);
  }

  onSelect(fn) {
    this.listeners.push(fn);
  }

  updateCursor(grabbing = false) {
    const panning = this.name === "pan" || this.spaceHeld;
    this.canvas.dataset.cursor = panning
      ? grabbing
        ? "grabbing"
        : "grab"
      : this.active?.cursor || "crosshair";
  }

  local2(e) {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  onDown(e) {
    if (!this.app.net.connected) return;
    this.canvas.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, this.local2(e));
    if (this.pointers.size === 2) {
      // Second finger: cancel any tool gesture and pinch instead.
      if (this.mode === "tool") this.active.cancel ? this.active.cancel() : this.active.up(e);
      this.mode = "pinch";
      this.pinch = this.pinchState();
      return;
    }
    if (this.pointers.size > 2) return;
    const panning = this.name === "pan" || this.spaceHeld || e.button === 1 || e.button === 2;
    if (panning) {
      this.mode = "pan";
      this.updateCursor(true);
      return;
    }
    if (e.button !== 0) return;
    this.mode = "tool";
    this.active.down(e, this.app.view.toBoard(...this.local2(e)));
  }

  onMove(e) {
    const prev = this.pointers.get(e.pointerId);
    const pos = this.local2(e);
    if (this.app.onPointerMove) this.app.onPointerMove(this.app.view.toBoard(...pos));
    if (!prev) {
      this.active?.hover?.(e, this.app.view.toBoard(...pos));
      return;
    }
    this.pointers.set(e.pointerId, pos);
    const { view, renderer } = this.app;
    if (this.mode === "pan") {
      view.panBy(pos[0] - prev[0], pos[1] - prev[1]);
      renderer.invalidate();
    } else if (this.mode === "pinch") {
      const next = this.pinchState();
      view.panBy(next.cx - this.pinch.cx, next.cy - this.pinch.cy);
      view.zoomAt(next.cx, next.cy, next.dist / this.pinch.dist);
      this.pinch = next;
      renderer.invalidate();
    } else if (this.mode === "tool") {
      const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ce of events.length ? events : [e]) {
        this.active.move(ce, view.toBoard(...this.local2(ce)));
      }
    }
  }

  onUp(e) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    if (this.mode === "tool") this.active.up(e, this.app.view.toBoard(...this.local2(e)));
    if (this.pointers.size === 0) {
      this.mode = null;
      this.updateCursor();
    } else if (this.mode === "pinch" && this.pointers.size === 1) {
      this.mode = "pan";
    }
  }

  /** Abort any gesture in progress (e.g. after a reconnect). */
  reset() {
    if (this.mode === "tool") this.active.cancel ? this.active.cancel() : this.active.up();
    this.pointers.clear();
    this.mode = null;
    for (const item of [...this.local]) item.finish?.();
    this.local.clear();
    this.app.renderer.hidden.clear();
  }

  pinchState() {
    const [[ax, ay], [bx, by]] = [...this.pointers.values()];
    return { cx: (ax + bx) / 2, cy: (ay + by) / 2, dist: Math.max(Math.hypot(ax - bx, ay - by), 1) };
  }

  onWheel(e) {
    e.preventDefault();
    const [sx, sy] = this.local2(e);
    const { view, renderer } = this.app;
    if (e.ctrlKey || e.metaKey || e.deltaMode !== 0 || !e.deltaX) {
      // Mouse wheel or trackpad pinch (ctrlKey): zoom around the pointer.
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      view.zoomAt(sx, sy, Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015)));
    } else {
      view.panBy(-e.deltaX, -e.deltaY);
    }
    renderer.invalidate();
  }
}
