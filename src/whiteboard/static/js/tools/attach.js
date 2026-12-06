// Attaching line ends to box shapes while drawing or dragging an end (docs/design/17-attached-lines.md).

import { ANCHOR_DOTS, attachedEnds, normBox } from "../shapes.js";
import { boxShapeAt } from "./label.js";

const SNAP_PX = 10; // distance to an anchor dot that pins the end there
const ACCENT = "#1971c2";

/**
 * The attachment for a line end at board position (x, y): {target, anchor}, or null.
 * Over a box shape the end floats on its outline; within SNAP_PX of one of the four side midpoints it
 * is pinned there. Alt (`free`) never attaches, and `other` (the other end's target id) is skipped,
 * since both ends can't attach to the same shape.
 */
export function snapAt(app, x, y, { free = false, other = null } = {}) {
  if (free) return null;
  const target = boxShapeAt(app, x, y);
  if (!target || target.op_id === other) return null;
  const b = normBox(target);
  const r = SNAP_PX / app.view.scale;
  for (const [fx, fy] of ANCHOR_DOTS) {
    if (Math.hypot(b.x0 + fx * b.w - x, b.y0 + fy * b.h - y) <= r) {
      return { target, anchor: { op_id: target.op_id, fx, fy } };
    }
  }
  return { target, anchor: { op_id: target.op_id } };
}

/** A copy of `line` with its drawn ends computed against the board (for previews). */
export function withEnds(app, line, get = (id) => app.state.objects.get(id)) {
  const { _bbox, _labelCache, _ends, ...rest } = line;
  const ends = attachedEnds(rest, get);
  return ends ? { ...rest, _ends: ends } : rest;
}

/** Highlight the shape an end would attach to, with its anchor dots (board space). */
export function drawAttachHint(ctx, scale, snap) {
  if (!snap) return;
  const b = normBox(snap.target);
  const px = 1 / scale;
  ctx.save();
  ctx.setLineDash([]);
  ctx.strokeStyle = ACCENT;
  ctx.lineWidth = 2 * px;
  ctx.strokeRect(b.x0 - 3 * px, b.y0 - 3 * px, b.w + 6 * px, b.h + 6 * px);
  for (const [fx, fy] of ANCHOR_DOTS) {
    const pinned = snap.anchor.fx === fx && snap.anchor.fy === fy;
    ctx.beginPath();
    ctx.arc(b.x0 + fx * b.w, b.y0 + fy * b.h, (pinned ? 5 : 3.5) * px, 0, Math.PI * 2);
    ctx.fillStyle = pinned ? ACCENT : "#ffffff";
    ctx.fill();
    ctx.lineWidth = 1.5 * px;
    ctx.stroke();
  }
  ctx.restore();
}
