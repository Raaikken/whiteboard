// Select, move and edit (docs/design/06-client-canvas.md, M3b). Anyone can edit any object;
// strokes still being drawn can't be selected. Moves and resizes are previewed locally and sent
// once on drop. A single selected shape gets resize handles (docs/design/13-shapes-and-labels.md).

import { topObjectAt } from "../geometry.js";
import { cardHeight } from "../mqtt-card.js";
import { MQTT_W_MAX, MQTT_W_MIN } from "../mqtt-model.js";
import { MAX_POINTS_PER_BATCH } from "../tools.js";
import { drawObject } from "../render.js";
import { grownGeometry, isBox, labelSize, lineEnds, minHeightForLabel, normBox } from "../shapes.js";
import { bbox, intersects } from "../state.js";
import { errorText, toast } from "../ui.js";
import { drawAttachHint, snapAt, withEnds } from "./attach.js";
import { tint } from "./shape.js";
import { textSize } from "./text.js";

const GEOMETRY = ["x1", "y1", "x2", "y2"];

const HIT_PX = 5;
const DRAG_THRESHOLD_PX = 3;
const MAX_IDS = 500;
const HANDLE_PX = 8; // drawn size
const HANDLE_HIT_PX = 7; // pick radius
const round2 = (v) => Math.round(v * 100) / 100;

// Box handles as fractions of the box; lines have one handle per end.
const BOX_HANDLES = {
  nw: [0, 0],
  n: [0.5, 0],
  ne: [1, 0],
  e: [1, 0.5],
  se: [1, 1],
  s: [0.5, 1],
  sw: [0, 1],
  w: [0, 0.5],
};
const HANDLE_CURSORS = {
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  p1: "move",
  p2: "move",
};

const DUPLICATE_OFFSET = 16;
// Paces duplicates well below the server's cap of 100 ops/s per connection.
const DUPLICATE_BURST = 40;
const DUPLICATE_GAP_MS = 25;

/** What a resize changes: a shape's corners (and a line's attachments), or a card's left edge and width. */
const geometryOf = (o) => {
  if (o.type === "mqtt") return { x: o.x, w: o.w };
  const g = { x1: o.x1, y1: o.y1, x2: o.x2, y2: o.y2 };
  return isBox(o.kind) ? g : { ...g, start: o.start ?? null, end: o.end ?? null };
};
const sameGeometry = (a, b) => Object.keys(a).every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
const isAttachedLine = (o) => o?.type === "shape" && !isBox(o.kind) && (o.start || o.end);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isOpenStroke = (obj) => obj.type === "stroke" && obj.open;

export class SelectTool {
  constructor(app) {
    this.app = app;
    this.cursor = "default";
    this.selection = new Set();
    this.drag = null; // {x, y, dx, dy, moving}
    this.marquee = null; // {x0, y0, x1, y1, base: Set}
    this.resize = null; // {id, handle, orig, geom}
    this.pendingResize = null; // {id, geom} until the server's update arrives
    app.renderer.overlayLayers.push({
      drawBoard: (ctx) => this.drawMoving(ctx),
      drawScreen: (ctx, view) => this.drawSelection(ctx, view),
    });
  }

  // ------------------------------------------------------------ pointer

  hitAt(x, y) {
    const r = HIT_PX / this.app.view.scale;
    return topObjectAt(this.app.state.objects, x, y, r, isOpenStroke);
  }

  down(e, [x, y]) {
    const handle = this.handleAt(x, y);
    if (handle) {
      const obj = this.resizable();
      this.resize = { id: obj.op_id, handle, orig: geometryOf(obj), geom: geometryOf(obj) };
      this.app.renderer.hidden.add(obj.op_id);
      this.hideFollowers(new Set([obj.op_id]));
      this.app.renderer.invalidate();
      return;
    }
    const hit = this.hitAt(x, y);
    if (hit) {
      if (e.shiftKey) {
        this.toggle(hit.op_id);
        return;
      }
      if (!this.selection.has(hit.op_id)) this.select([hit.op_id]);
      this.drag = { x, y, dx: 0, dy: 0, moving: false };
    } else {
      const base = e.shiftKey ? new Set(this.selection) : new Set();
      if (!e.shiftKey) this.select([]);
      this.marquee = { x0: x, y0: y, x1: x, y1: y, base };
    }
    this.changed();
  }

  hover(e, [x, y]) {
    const handle = this.handleAt(x, y);
    const hit = !handle && this.hitAt(x, y);
    const cursor = handle
      ? HANDLE_CURSORS[handle]
      : hit && this.selection.has(hit.op_id)
        ? "move"
        : hit
          ? "pointer"
          : "default";
    if (cursor !== this.cursor) {
      this.cursor = cursor === "pointer" ? "default" : cursor;
      this.app.tools.updateCursor();
    }
  }

  move(e, [x, y]) {
    const { drag, marquee, resize } = this;
    if (resize) {
      const obj = this.app.state.objects.get(resize.id);
      if (obj) resize.geom = this.resizedGeometry(obj, resize, x, y, e.shiftKey, e.altKey);
      this.app.renderer.invalidateOverlay();
    } else if (drag) {
      drag.dx = x - drag.x;
      drag.dy = y - drag.y;
      if (!drag.moving) {
        if (Math.hypot(drag.dx, drag.dy) * this.app.view.scale < DRAG_THRESHOLD_PX) return;
        drag.moving = true;
        for (const id of this.selection) this.app.renderer.hidden.add(id);
        this.hideFollowers(this.selection);
        this.app.renderer.invalidate();
      }
      this.app.renderer.invalidateOverlay();
    } else if (marquee) {
      marquee.x1 = x;
      marquee.y1 = y;
      const rect = {
        x0: Math.min(marquee.x0, x),
        y0: Math.min(marquee.y0, y),
        x1: Math.max(marquee.x0, x),
        y1: Math.max(marquee.y0, y),
      };
      const ids = new Set(marquee.base);
      for (const obj of this.app.state.objects.values()) {
        if (!isOpenStroke(obj) && intersects(bbox(obj), rect)) ids.add(obj.op_id);
      }
      this.selection = ids;
      this.changed();
    }
  }

  async up() {
    if (this.resize) return this.finishResize();
    const { drag } = this;
    this.drag = null;
    this.marquee = null;
    this.changed();
    if (!drag?.moving) return;
    const ids = [...this.selection];
    const dx = round2(drag.dx);
    const dy = round2(drag.dy);
    // Keep the moved preview until the server's update has arrived through the stream.
    this.pendingMove = { ids, dx, dy };
    if (dx || dy) await this.send({ dx, dy }, ids, { detached: this.detachedBy(ids) });
    this.pendingMove = null;
    for (const id of ids) this.app.renderer.hidden.delete(id);
    this.showFollowers();
    this.app.renderer.invalidate();
  }

  cancel() {
    if (this.drag?.moving) for (const id of this.selection) this.app.renderer.hidden.delete(id);
    if (this.resize) this.app.renderer.hidden.delete(this.resize.id);
    this.showFollowers();
    this.hint = null;
    this.resize = null;
    this.drag = null;
    this.marquee = null;
    this.changed();
  }

  deactivate() {
    this.cancel();
    this.select([]);
  }

  // ------------------------------------------------------------ attached lines (doc 17)

  /** Hide the lines attached to `ids` (but not among them): drawMoving draws them following. */
  hideFollowers(ids) {
    this.followers = [];
    for (const obj of this.app.state.objects.values()) {
      if (!isAttachedLine(obj) || ids.has(obj.op_id)) continue;
      if (ids.has(obj.start?.op_id) || ids.has(obj.end?.op_id)) {
        this.followers.push(obj.op_id);
        this.app.renderer.hidden.add(obj.op_id);
      }
    }
  }

  showFollowers() {
    for (const id of this.followers ?? []) this.app.renderer.hidden.delete(id);
    this.followers = [];
  }

  /** The attachments a move of `ids` detaches: ends of moved lines whose shape stays put. */
  detachedBy(ids) {
    const moved = new Set(ids);
    const out = [];
    for (const id of ids) {
      const line = this.app.state.objects.get(id);
      if (!isAttachedLine(line)) continue;
      const item = { id };
      for (const k of ["start", "end"]) if (line[k] && !moved.has(line[k].op_id)) item[k] = line[k];
      if (Object.keys(item).length > 1) out.push(item);
    }
    return out;
  }

  /** How a line in a move is previewed: the ends that will detach are drawn where they are. */
  movingLine(line, moved) {
    const keep = (a) => (a && moved.has(a.op_id) ? a : null);
    const { _ends, ...rest } = line;
    return withEnds(this.app, { ...rest, start: keep(line.start), end: keep(line.end) });
  }

  // ------------------------------------------------------------ resize

  /** The selected shape or card, if exactly one is selected. */
  resizable() {
    if (this.selection.size !== 1) return null;
    const obj = this.app.state.objects.get([...this.selection][0]);
    return obj?.type === "shape" || obj?.type === "mqtt" ? obj : null;
  }

  handlePositions(obj) {
    if (obj.type === "mqtt") {
      const mid = obj.y + cardHeight(obj) / 2;
      return { w: [obj.x, mid], e: [obj.x + obj.w, mid] };
    }
    if (!isBox(obj.kind)) {
      const e = lineEnds(obj);
      return {
        p1: [e.x1, e.y1],
        p2: [e.x2, e.y2],
      };
    }
    const b = normBox(obj);
    return Object.fromEntries(
      Object.entries(BOX_HANDLES).map(([name, [fx, fy]]) => [name, [b.x0 + fx * b.w, b.y0 + fy * b.h]]),
    );
  }

  handleAt(x, y) {
    const obj = this.resizable();
    if (!obj || this.drag) return null;
    const scale = this.app.view.scale;
    for (const [name, [hx, hy]] of Object.entries(this.handlePositions(obj))) {
      if (Math.hypot(hx - x, hy - y) * scale <= HANDLE_HIT_PX) return name;
    }
    return null;
  }

  /** New geometry for dragging `resize.handle` to (x, y). Shift keeps proportions or snaps to 45°. */
  resizedGeometry(obj, { handle, orig }, x, y, shift, alt = false) {
    if (obj.type === "mqtt") {
      // Cards change width only; the west handle moves the left edge.
      const clamp = (w) => Math.min(MQTT_W_MAX, Math.max(MQTT_W_MIN, w));
      if (handle === "e") return { x: orig.x, w: round2(clamp(x - orig.x)) };
      const right = orig.x + orig.w;
      const w = round2(clamp(right - x));
      return { x: round2(right - w), w };
    }
    if (!isBox(obj.kind)) {
      const drawn = lineEnds(obj);
      const [fx, fy] = handle === "p1" ? [drawn.x2, drawn.y2] : [drawn.x1, drawn.y1];
      let [px, py] = [x, y];
      if (shift) {
        const step = Math.PI / 4;
        const angle = Math.round(Math.atan2(py - fy, px - fx) / step) * step;
        const len = Math.hypot(px - fx, py - fy);
        [px, py] = [fx + Math.cos(angle) * len, fy + Math.sin(angle) * len];
      }
      const g = { ...orig };
      if (handle === "p1") [g.x1, g.y1] = [px, py];
      else [g.x2, g.y2] = [px, py];
      // The dragged end attaches to the shape under it (Alt: stays free).
      const [own, other] = handle === "p1" ? ["start", "end"] : ["end", "start"];
      this.hint = snapAt(this.app, px, py, { free: alt, other: orig[other]?.op_id });
      return { ...roundGeometry(g), [own]: this.hint?.anchor ?? null, [other]: orig[other] };
    }
    const b = normBox(orig);
    let { x0, y0, x1, y1 } = b;
    if (handle.includes("w")) x0 = x;
    if (handle.includes("e")) x1 = x;
    if (handle.includes("n")) y0 = y;
    if (handle.includes("s")) y1 = y;
    if (shift && handle.length === 2 && b.w && b.h) {
      const ratio = b.w / b.h;
      let w = x1 - x0;
      let h = y1 - y0;
      if (Math.abs(w) / ratio > Math.abs(h)) h = (Math.sign(h) || 1) * (Math.abs(w) / ratio);
      else w = (Math.sign(w) || 1) * Math.abs(h) * ratio;
      if (handle.includes("w")) x0 = x1 - w;
      else x1 = x0 + w;
      if (handle.includes("n")) y0 = y1 - h;
      else y1 = y0 + h;
    }
    const g = normBox({ x1: x0, y1: y0, x2: x1, y2: y1 });
    // Never smaller than the label needs: extend away from the edge that stays put.
    const need = minHeightForLabel({ ...obj, x1: g.x0, y1: g.y0, x2: g.x1, y2: g.y1 });
    if (need && g.h < need) {
      const fixedY = handle.includes("n") ? b.y1 : b.y0;
      if (handle.includes("n") && fixedY >= g.y1) g.y0 = g.y1 - need;
      else g.y1 = g.y0 + need;
    }
    return roundGeometry({ x1: g.x0, y1: g.y0, x2: g.x1, y2: g.y1 });
  }

  async finishResize() {
    const { id, orig, geom } = this.resize;
    this.resize = null;
    this.hint = null;
    if (!sameGeometry(orig, geom)) {
      // Keep the preview until the server's update has arrived through the stream.
      this.pendingResize = { id, geom };
      const props = "w" in geom ? { w: geom.w, ...(geom.x !== orig.x && { dx: round2(geom.x - orig.x) }) } : geom;
      await this.send(props, [id]);
      this.pendingResize = null;
    }
    this.app.renderer.hidden.delete(id);
    this.showFollowers();
    this.app.renderer.invalidate();
    this.changed();
  }

  /** The object as currently shown: with the geometry of a resize in progress. */
  displayed(obj) {
    const r = this.resize ?? this.pendingResize;
    if (!r || r.id !== obj.op_id) return obj;
    const { _bbox, _labelCache, _layout, _ends, ...rest } = obj;
    const shown = { ...rest, ...r.geom };
    return isAttachedLine(shown) ? withEnds(this.app, shown) : shown;
  }

  // ------------------------------------------------------------ selection

  select(ids) {
    this.selection = new Set(ids);
    this.changed();
  }

  toggle(id) {
    if (this.selection.has(id)) this.selection.delete(id);
    else this.selection.add(id);
    this.changed();
  }

  /** Drop ids that were erased or are being drawn (after ops or a resync). */
  prune() {
    const { objects } = this.app.state;
    let changed = false;
    for (const id of this.selection) {
      const obj = objects.get(id);
      if (!obj || isOpenStroke(obj)) {
        this.selection.delete(id);
        changed = true;
      }
    }
    if (changed || this.selection.size) this.changed();
  }

  changed() {
    this.app.renderer.invalidateOverlay();
    this.app.onSelection?.(this.selection);
  }

  // ------------------------------------------------------------ edits

  /**
   * Send an update in chunks. Unless `record` is false, it becomes one undo entry: a move, or the
   * property values before and after (a card resized from its left edge also moves: `x`).
   */
  async send(props, ids = [...this.selection], { record = true, detached = [] } = {}) {
    const { history } = this.app;
    const { dx = 0, dy = 0, ...rest } = props;
    const keys = [...Object.keys(rest), ...(dx ? ["x"] : []), ...(dy ? ["y"] : [])];
    const before = record && Object.keys(rest).length ? history.capture(ids, keys) : null;
    let ok = false;
    for (let i = 0; i < ids.length; i += MAX_IDS) {
      const ack = await this.app.net.request("update", { op_ids: ids.slice(i, i + MAX_IDS), ...props });
      if (ack.error) toast(errorText(ack));
      else ok = true;
    }
    if (!record || !ok) return;
    if (before) history.commit(before);
    else history.move(ids, dx, dy, detached);
  }

  /** Run `edit` (several updates) as one undo entry over `keys` of `ids`. */
  async recorded(ids, keys, edit) {
    const before = this.app.history.capture(ids, keys);
    await edit();
    this.app.history.commit(before);
  }

  /** Apply a toolbar style change to the selection. Returns true if it was used. */
  applyStyle(change) {
    if (!this.selection.size) return false;
    const props = {};
    if ("color" in change) props.color = change.color;
    if ("width" in change) {
      props.width = change.width;
      props.size = textSize(change.width);
      props.label_size = labelSize(change.width);
    }
    if ("fill" in change) props.fill = change.fill ? tint(this.app.style.color) : null;
    const ids = [...this.selection];
    const only = ids.length === 1 && this.app.state.objects.get(ids[0]);
    if (only?.type === "shape" && "label_size" in props) {
      // One shape: the new label size and the size it needs travel in one op.
      Object.assign(props, grownGeometry(only, { label_size: props.label_size }) ?? {});
      this.send(props, ids);
    } else if ("label_size" in props) {
      // Labels may need more room: the restyle and the growing are one undo entry.
      this.recorded(ids, [...Object.keys(props), ...GEOMETRY], async () => {
        await this.send(props, ids, { record: false });
        await this.growToFit(ids);
      });
    } else {
      this.send(props, ids);
    }
    return true;
  }

  /**
   * Change the kind of the selected shapes that can take it (box kinds to box kinds, lines to
   * lines). Returns false if no selected shape can.
   */
  changeKind(kind) {
    const { objects } = this.app.state;
    const ids = [...this.selection].filter((id) => {
      const obj = objects.get(id);
      return obj?.type === "shape" && obj.kind !== kind && isBox(obj.kind) === isBox(kind);
    });
    if (!ids.length) return false;
    if (ids.length === 1) {
      // One shape: the new kind and the size it needs travel in one op.
      const geometry = grownGeometry(objects.get(ids[0]), { kind }) ?? {};
      this.send({ kind, ...geometry }, ids);
    } else {
      this.recorded(ids, ["kind", ...GEOMETRY], async () => {
        await this.send({ kind }, ids, { record: false });
        await this.growToFit(ids);
      });
    }
    return true;
  }

  /** Grow each shape whose label no longer fits; one update per shape (geometry is per object). */
  async growToFit(ids) {
    for (const id of ids) {
      const obj = this.app.state.objects.get(id);
      const geometry = obj?.type === "shape" && grownGeometry(obj);
      if (geometry) await this.send(geometry, [id], { record: false });
    }
  }

  /**
   * Duplicate the selection 16 units down and right, as normal create ops, and select the copies.
   * Strokes are sent as start, append batches and end.
   */
  async duplicate() {
    const { app } = this;
    const objects = [...app.state.objects.values()].filter(
      (o) => this.selection.has(o.op_id) && !isOpenStroke(o),
    );
    if (!objects.length) return [];
    // Attached lines go last, so the copies of their shapes already have ids (doc 17).
    objects.sort((a, b) => Boolean(isAttachedLine(a)) - Boolean(isAttachedLine(b)));
    const newId = new Map();
    const d = DUPLICATE_OFFSET;
    const moved = (v) => round2(v + d);
    let sent = 0;
    const request = async (event, payload) => {
      if (++sent > DUPLICATE_BURST) await sleep(DUPLICATE_GAP_MS);
      return app.net.request(event, payload);
    };
    const copies = [];
    for (const o of objects) {
      let ack;
      if (o.type === "shape") {
        // A copied line stays attached to copied shapes; other ends become free where they're drawn.
        const e = lineEnds(o);
        const copyOf = (a) => (a && newId.has(a.op_id) ? { ...a, op_id: newId.get(a.op_id) } : null);
        const ends = isBox(o.kind) ? {} : { start: copyOf(o.start), end: copyOf(o.end) };
        ack = await request("shape", {
          kind: o.kind, x1: moved(e.x1), y1: moved(e.y1), x2: moved(e.x2), y2: moved(e.y2),
          color: o.color, width: o.width, fill: o.fill, label: o.label, label_size: o.label_size, ...ends,
        });
      } else if (o.type === "text") {
        ack = await request("text", { x: moved(o.x), y: moved(o.y), text: o.text, size: o.size, color: o.color });
      } else if (o.type === "mqtt") {
        const { op_id, author, type, x, y, ...fields } = o;
        for (const k of Object.keys(fields)) if (k.startsWith("_")) delete fields[k];
        ack = await request("mqtt", { ...fields, x: moved(x), y: moved(y) });
      } else if (o.type === "stroke") {
        const points = o.points.map(([px, py]) => [moved(px), moved(py)]);
        ack = await request("stroke", {
          phase: "start", color: o.color, width: o.width, points: points.slice(0, MAX_POINTS_PER_BATCH),
        });
        if (!ack.error) {
          for (let i = MAX_POINTS_PER_BATCH; i < points.length; i += MAX_POINTS_PER_BATCH) {
            const batch = points.slice(i, i + MAX_POINTS_PER_BATCH);
            await request("stroke", { phase: "append", op_id: ack.op_id, points: batch });
          }
          await request("stroke", { phase: "end", op_id: ack.op_id });
        }
      }
      if (ack?.error) {
        toast(errorText(ack));
        break;
      }
      if (ack) {
        copies.push(ack.op_id);
        newId.set(o.op_id, ack.op_id);
      }
    }
    app.history.create(copies);
    this.select(copies);
    return copies;
  }

  async deleteSelection() {
    const ids = [...this.selection];
    if (!ids.length) return;
    this.select([]);
    const erased = [];
    for (let i = 0; i < ids.length; i += MAX_IDS) {
      const chunk = ids.slice(i, i + MAX_IDS);
      const ack = await this.app.net.request("erase", { op_ids: chunk });
      if (ack.error) toast(errorText(ack));
      else if (ack.seq !== null) erased.push(...chunk);
    }
    this.app.history.erase(erased);
  }

  // ------------------------------------------------------------ drawing

  movingOffset() {
    if (this.drag?.moving) return [this.drag.dx, this.drag.dy];
    if (this.pendingMove) return [this.pendingMove.dx, this.pendingMove.dy];
    return null;
  }

  drawMoving(ctx) {
    const { objects } = this.app.state;
    const r = this.resize ?? this.pendingResize;
    const offset = this.movingOffset();
    const ids = this.pendingMove?.ids ?? [...this.selection];
    const moved = new Set(ids);
    // Lines attached to what is being moved or resized follow it.
    const get = (id) => {
      const obj = objects.get(id);
      if (!obj) return obj;
      if (r && id === r.id) return this.displayed(obj);
      if (offset && moved.has(id) && obj.type === "shape") {
        const [dx, dy] = offset;
        return { ...obj, x1: obj.x1 + dx, y1: obj.y1 + dy, x2: obj.x2 + dx, y2: obj.y2 + dy };
      }
      return obj;
    };
    for (const id of this.followers ?? []) {
      const line = objects.get(id);
      if (line) drawObject(ctx, withEnds(this.app, line, get));
    }
    if (r) {
      const obj = objects.get(r.id);
      if (obj) drawObject(ctx, this.displayed(obj));
      if (this.resize) drawAttachHint(ctx, this.app.view.scale, this.hint);
    }
    if (!offset) return;
    ctx.translate(offset[0], offset[1]);
    for (const id of ids) {
      const obj = objects.get(id);
      if (obj) drawObject(ctx, isAttachedLine(obj) ? this.movingLine(obj, moved) : obj);
    }
  }

  drawSelection(ctx, view) {
    const [ox, oy] = this.movingOffset() || [0, 0];
    ctx.strokeStyle = "#1971c2";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    for (const id of this.selection) {
      const obj = this.app.state.objects.get(id);
      if (!obj) continue;
      const b = bbox(this.displayed(obj));
      const [x0, y0] = view.toScreen(b.x0 + ox, b.y0 + oy);
      const [x1, y1] = view.toScreen(b.x1 + ox, b.y1 + oy);
      ctx.strokeRect(x0 - 2, y0 - 2, x1 - x0 + 4, y1 - y0 + 4);
    }
    this.drawHandles(ctx, view);
    const m = this.marquee;
    if (m) {
      const [x0, y0] = view.toScreen(m.x0, m.y0);
      const [x1, y1] = view.toScreen(m.x1, m.y1);
      ctx.fillStyle = "#1971c214";
      ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    }
    ctx.setLineDash([]);
  }

  drawHandles(ctx, view) {
    const obj = this.resizable();
    if (!obj || this.drag?.moving || this.pendingMove) return;
    ctx.save();
    ctx.setLineDash([]);
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#1971c2";
    ctx.lineWidth = 1.5;
    const shown = this.displayed(obj);
    for (const [name, [hx, hy]] of Object.entries(this.handlePositions(shown))) {
      const [sx, sy] = view.toScreen(hx, hy);
      const half = HANDLE_PX / 2;
      // An attached line end is a filled dot (docs/design/17-attached-lines.md).
      const attached = (name === "p1" && shown.start) || (name === "p2" && shown.end);
      if (attached) {
        ctx.beginPath();
        ctx.arc(sx, sy, half + 1, 0, Math.PI * 2);
        ctx.fillStyle = "#1971c2";
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        continue;
      }
      ctx.fillRect(sx - half, sy - half, HANDLE_PX, HANDLE_PX);
      ctx.strokeRect(sx - half, sy - half, HANDLE_PX, HANDLE_PX);
    }
    ctx.restore();
  }
}

function roundGeometry(g) {
  return { x1: round2(g.x1), y1: round2(g.y1), x2: round2(g.x2), y2: round2(g.y2) };
}
