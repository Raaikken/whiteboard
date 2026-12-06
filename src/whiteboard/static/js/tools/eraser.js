// Object eraser: drag over objects to remove them whole (docs/design/08-erase-clear-undo.md).
// Hit objects are hidden at once and sent in batches every 40 ms.

import { hitObject } from "../geometry.js";
import { errorText, toast } from "../ui.js";

const RADIUS_PX = 8;
const BATCH_MS = 40;
const MAX_ERASE_IDS = 500;

export class EraserTool {
  constructor(app) {
    this.app = app;
    this.cursor = "none";
    this.pending = new Set();
    this.pos = null;
    this.active = false;
    app.renderer.overlayLayers.push({
      drawScreen: (ctx, view) => {
        if (!this.pos || app.tools.name !== "eraser") return;
        const [sx, sy] = view.toScreen(...this.pos);
        ctx.beginPath();
        ctx.arc(sx, sy, RADIUS_PX, 0, Math.PI * 2);
        ctx.fillStyle = "#ffffffaa";
        ctx.fill();
        ctx.strokeStyle = "#495057";
        ctx.lineWidth = 1;
        ctx.stroke();
      },
    });
  }

  down(e, pos) {
    this.active = true;
    this.gesture = { ids: [], acks: [] }; // one drag is one undo entry
    this.timer = setInterval(() => this.flush(), BATCH_MS);
    this.move(e, pos);
  }

  hover(e, pos) {
    this.pos = pos;
    this.app.renderer.invalidateOverlay();
  }

  move(e, [x, y]) {
    this.hover(e, [x, y]);
    if (!this.active) return;
    const { app } = this;
    const r = RADIUS_PX / app.view.scale;
    let hit = false;
    for (const obj of app.state.objects.values()) {
      if (app.renderer.hidden.has(obj.op_id)) continue;
      if (obj.type === "stroke" && obj.open) continue; // still being drawn
      if (hitObject(obj, x, y, r)) {
        this.pending.add(obj.op_id);
        app.renderer.hidden.add(obj.op_id);
        hit = true;
      }
    }
    if (hit) app.renderer.invalidate();
  }

  up() {
    this.active = false;
    clearInterval(this.timer);
    this.flush();
    const gesture = this.gesture;
    this.gesture = null;
    if (gesture) Promise.all(gesture.acks).then(() => this.app.history.erase(gesture.ids));
  }

  flush() {
    if (!this.pending.size) return;
    const ids = [...this.pending].slice(0, MAX_ERASE_IDS);
    for (const id of ids) this.pending.delete(id);
    const { app } = this;
    const gesture = this.gesture;
    const sent = app.net.request("erase", { op_ids: ids }).then((ack) => {
      if (ack.error) toast(errorText(ack));
      else if (ack.seq !== null) gesture?.ids.push(...ids);
      // Erased objects have left the state through the stream; unhide whatever is left.
      for (const id of ids) app.renderer.hidden.delete(id);
      app.renderer.invalidate();
    });
    gesture?.acks.push(sent);
    if (this.pending.size) this.flush();
  }

  deactivate() {
    this.pos = null;
    this.app.renderer.invalidateOverlay();
  }
}
