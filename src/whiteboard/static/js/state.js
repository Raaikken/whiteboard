// Local board model (docs/design/05-join-and-sync.md). No DOM access.
// `objects` is a Map in insertion order, which is the z-order.

import { cardHeight } from "./mqtt-card.js";
import { TEXT_LINE_HEIGHT, arrowHeadLength, attachedEnds, lineEnds, lineLabelRect } from "./shapes.js";

export { TEXT_LINE_HEIGHT, arrowHeadLength };

export class BoardState {
  constructor() {
    this.objects = new Map();
    this.seq = 0;
    this.you = null;
    this.settings = { asyncapi_version: "" };
  }

  load(snapshot) {
    this.objects = new Map();
    for (const obj of snapshot.objects) this.objects.set(obj.op_id, obj);
    this.seq = snapshot.seq;
    this.you = snapshot.you;
    this.settings = { asyncapi_version: "", ...snapshot.settings };
    this.refreshEnds();
  }

  /**
   * Recompute where attached line ends are drawn (docs/design/17-attached-lines.md): on the outline of
   * the shape they're attached to. Lines whose drawn ends changed lose their cached bbox.
   */
  refreshEnds() {
    const get = (id) => this.objects.get(id);
    for (const obj of this.objects.values()) {
      if (obj.type !== "shape") continue;
      const ends = obj.start || obj.end ? attachedEnds(obj, get) : null;
      const old = obj._ends ?? null;
      if (ends === old || (ends && old && ["x1", "y1", "x2", "y2"].every((k) => ends[k] === old[k]))) continue;
      if (ends) obj._ends = ends;
      else delete obj._ends;
      invalidate(obj);
    }
  }

  /**
   * Apply one op from the server's ordered stream.
   * Returns "applied", "duplicate" (seq already seen) or "gap" (an op was missed).
   */
  applyOp(event, op) {
    if (op.seq <= this.seq) return "duplicate";
    if (op.seq !== this.seq + 1) return "gap";
    this.seq = op.seq;
    if (event === "settings") {
      const { seq, author, ...settings } = op;
      Object.assign(this.settings, settings);
      return "applied";
    }
    const handler = APPLY[event];
    if (handler) handler(this.objects, op);
    if (REFRESH_ENDS.has(event)) this.refreshEnds();
    return "applied";
  }
}

// Ops that can change where an attached line end is drawn.
const REFRESH_ENDS = new Set(["shape", "update", "restore", "erase"]);

/** The server's recomputed attached lines (`attached` on update and restore). */
function applyAttached(objects, op) {
  for (const e of op.attached ?? []) {
    const line = objects.get(e.op_id);
    if (!line) continue;
    Object.assign(line, { x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2, start: e.start, end: e.end });
    invalidate(line);
  }
}

const APPLY = {
  stroke(objects, op) {
    if (op.phase === "start") {
      objects.set(op.op_id, {
        op_id: op.op_id,
        type: "stroke",
        author: op.author,
        color: op.color,
        width: op.width,
        points: op.points.slice(),
        open: true,
      });
      return;
    }
    const obj = objects.get(op.op_id);
    if (!obj) return;
    if (op.phase === "append") {
      for (const pt of op.points) obj.points.push(pt);
      invalidate(obj);
    } else if (op.phase === "end") {
      obj.open = false;
    }
  },

  shape(objects, op) {
    const { seq, ...obj } = op;
    objects.set(op.op_id, { ...obj, type: "shape" });
  },

  text(objects, op) {
    const { seq, ...obj } = op;
    objects.set(op.op_id, { ...obj, type: "text" });
  },

  mqtt(objects, op) {
    const { seq, ...obj } = op;
    objects.set(op.op_id, { ...obj, type: "mqtt" });
  },

  erase(objects, op) {
    for (const id of op.op_ids) objects.delete(id);
  },

  // Erased objects come back with their op_id, at their z-order position: op_id order
  // (docs/design/16-undo-redo.md). The Map is rebuilt in place unless they all go on top.
  restore(objects, op) {
    const last = [...objects.keys()].at(-1) ?? 0;
    const back = op.objects.map((o) => ({ ...o }));
    if (back.every((o) => o.op_id > last)) {
      for (const obj of back) objects.set(obj.op_id, obj);
      applyAttached(objects, op);
      return;
    }
    const all = [...objects.values(), ...back].sort((a, b) => a.op_id - b.op_id);
    objects.clear();
    for (const obj of all) objects.set(obj.op_id, obj);
    applyAttached(objects, op);
  },

  clear(objects) {
    objects.clear();
  },

  update(objects, op) {
    const dx = op.dx || 0;
    const dy = op.dy || 0;
    for (const id of op.op_ids) {
      const obj = objects.get(id);
      if (!obj) continue;
      if (dx || dy) translate(obj, dx, dy);
      for (const prop of UPDATABLE[obj.type]) if (prop in op) obj[prop] = op[prop];
      if ("text" in op || "size" in op) delete obj._textWidth;
      invalidate(obj);
    }
    applyAttached(objects, op);
  },
};

/** Which `update` properties each object type has (docs/design/02-protocol.md). */
export const UPDATABLE = {
  stroke: ["color", "width"],
  shape: ["color", "width", "fill", "label", "label_size", "kind", "x1", "y1", "x2", "y2", "start", "end"],
  text: ["color", "size", "text"],
  mqtt: ["color", "qos", "retain", "w", "topic", "sender", "receiver", "rate", "payload", "notes"],
};

const round2 = (v) => Math.round(v * 100) / 100;

/** Move an object by (dx, dy) in place, rounding like the server does. */
export function translate(obj, dx, dy) {
  if (obj.type === "stroke") {
    obj.points = obj.points.map(([x, y]) => [round2(x + dx), round2(y + dy)]);
  } else if (obj.type === "shape") {
    obj.x1 = round2(obj.x1 + dx);
    obj.x2 = round2(obj.x2 + dx);
    obj.y1 = round2(obj.y1 + dy);
    obj.y2 = round2(obj.y2 + dy);
  } else if (obj.type === "text" || obj.type === "mqtt") {
    obj.x = round2(obj.x + dx);
    obj.y = round2(obj.y + dy);
  }
}

const TEXT_CHAR_WIDTH = 0.6; // estimate until the renderer has measured the text

export function invalidate(obj) {
  delete obj._bbox;
  delete obj._labelCache;
}

/** Board-space bounding box of an object, padded by its line width. Cached. */
export function bbox(obj) {
  if (obj._bbox) return obj._bbox;
  let box;
  let pad = (obj.width || 0) / 2 + 1;
  if (obj.type === "stroke") {
    box = pointsBox(obj.points);
  } else if (obj.type === "shape") {
    const e = lineEnds(obj);
    box = {
      x0: Math.min(e.x1, e.x2),
      y0: Math.min(e.y1, e.y2),
      x1: Math.max(e.x1, e.x2),
      y1: Math.max(e.y1, e.y2),
    };
    if (obj.kind === "arrow") pad += arrowHeadLength(obj.width);
    const label = lineLabelRect(obj);
    if (label) box = union(box, label);
  } else if (obj.type === "text") {
    const lines = obj.text.split("\n");
    const width =
      obj._textWidth ?? Math.max(...lines.map((l) => l.length)) * obj.size * TEXT_CHAR_WIDTH;
    box = { x0: obj.x, y0: obj.y, x1: obj.x + width, y1: obj.y + lines.length * obj.size * TEXT_LINE_HEIGHT };
  } else if (obj.type === "mqtt") {
    box = { x0: obj.x, y0: obj.y, x1: obj.x + obj.w, y1: obj.y + cardHeight(obj) };
  } else {
    box = { x0: 0, y0: 0, x1: 0, y1: 0 };
  }
  box = { x0: box.x0 - pad, y0: box.y0 - pad, x1: box.x1 + pad, y1: box.y1 + pad };
  obj._bbox = box;
  return box;
}

export function pointsBox(points) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of points) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return { x0, y0, x1, y1 };
}

function union(a, b) {
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

export function intersects(a, b) {
  return a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;
}

/** Bounding box of all objects, or null for an empty board. */
export function contentBox(objects) {
  let box = null;
  for (const obj of objects.values()) {
    const b = bbox(obj);
    box = box
      ? {
          x0: Math.min(box.x0, b.x0),
          y0: Math.min(box.y0, b.y0),
          x1: Math.max(box.x1, b.x1),
          y1: Math.max(box.y1, b.y1),
        }
      : { ...b };
  }
  return box;
}
