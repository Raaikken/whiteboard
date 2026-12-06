// Hit testing in board coordinates (docs/design/08-erase-clear-undo.md). No DOM access.

import { isBox, lineEnds, lineLabelRect, normBox } from "./shapes.js";
import { bbox, intersects } from "./state.js";

export function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function strokeHit(obj, x, y, r) {
  const reach = r + obj.width / 2;
  const pts = obj.points;
  if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]) <= reach;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    if (distToSegment(x, y, ax, ay, bx, by) <= reach) return true;
  }
  return false;
}

function rectHit(obj, x, y, r) {
  const x0 = Math.min(obj.x1, obj.x2);
  const x1 = Math.max(obj.x1, obj.x2);
  const y0 = Math.min(obj.y1, obj.y2);
  const y1 = Math.max(obj.y1, obj.y2);
  const inside = x >= x0 && x <= x1 && y >= y0 && y <= y1;
  if (inside && obj.fill) return true;
  const reach = r + obj.width / 2;
  return (
    distToSegment(x, y, x0, y0, x1, y0) <= reach ||
    distToSegment(x, y, x1, y0, x1, y1) <= reach ||
    distToSegment(x, y, x1, y1, x0, y1) <= reach ||
    distToSegment(x, y, x0, y1, x0, y0) <= reach
  );
}

function ellipseHit(obj, x, y, r) {
  const cx = (obj.x1 + obj.x2) / 2;
  const cy = (obj.y1 + obj.y2) / 2;
  const rx = Math.abs(obj.x2 - obj.x1) / 2;
  const ry = Math.abs(obj.y2 - obj.y1) / 2;
  const reach = r + obj.width / 2;
  if (rx < 1e-6 || ry < 1e-6) return distToSegment(x, y, obj.x1, obj.y1, obj.x2, obj.y2) <= reach;
  const k = Math.hypot((x - cx) / rx, (y - cy) / ry); // 1 on the outline
  if (k <= 1 && obj.fill) return true;
  // Approximate distance to the outline, scaled by the radius in this direction.
  const radius = k ? Math.hypot(x - cx, y - cy) / k : Math.min(rx, ry);
  return Math.abs(k - 1) * radius <= reach;
}

function diamondHit(obj, x, y, r) {
  const b = normBox(obj);
  const cx = b.x0 + b.w / 2;
  const cy = b.y0 + b.h / 2;
  if (obj.fill && b.w && b.h && Math.abs(x - cx) / (b.w / 2) + Math.abs(y - cy) / (b.h / 2) <= 1) {
    return true;
  }
  const reach = r + obj.width / 2;
  const corners = [
    [cx, b.y0],
    [b.x1, cy],
    [cx, b.y1],
    [b.x0, cy],
  ];
  return corners.some(([ax, ay], i) => {
    const [bx, by] = corners[(i + 1) % 4];
    return distToSegment(x, y, ax, ay, bx, by) <= reach;
  });
}

function inside(rect, x, y) {
  return x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1;
}

function shapeHit(obj, x, y, r) {
  if (isBox(obj.kind)) {
    // A labeled shape is hit anywhere inside its box, so its label can be clicked.
    if (obj.label && inside(normBox(obj), x, y)) return true;
    if (obj.kind === "ellipse" || obj.kind === "cloud") return ellipseHit(obj, x, y, r);
    if (obj.kind === "diamond") return diamondHit(obj, x, y, r);
    return rectHit(obj, x, y, r); // rect, roundrect, cylinder: close enough to their outline
  }
  const label = lineLabelRect(obj);
  if (label && inside(label, x, y)) return true;
  const e = lineEnds(obj);
  return distToSegment(x, y, e.x1, e.y1, e.x2, e.y2) <= r + obj.width / 2;
}

/** Does a circle of radius `r` at (x, y) touch the object? */
export function hitObject(obj, x, y, r = 0) {
  if (!intersects(bbox(obj), { x0: x - r, y0: y - r, x1: x + r, y1: y + r })) return false;
  if (obj.type === "stroke") return strokeHit(obj, x, y, r);
  if (obj.type === "text" || obj.type === "mqtt") return true; // the bounding box is the hit area
  if (obj.type === "shape") return shapeHit(obj, x, y, r);
  return false;
}

/** Topmost object at (x, y), or null. `skip(obj)` excludes objects. */
export function topObjectAt(objects, x, y, r, skip = () => false) {
  const all = [...objects.values()];
  for (let i = all.length - 1; i >= 0; i--) {
    if (!skip(all[i]) && hitObject(all[i], x, y, r)) return all[i];
  }
  return null;
}
