// Diagram shapes: outlines, text boxes and labels (docs/design/13-shapes-and-labels.md).
// Pure geometry plus canvas drawing; text is measured on one offscreen canvas so that every
// caller (renderer, editor, grow-to-fit) gets the same numbers.

export const TEXT_LINE_HEIGHT = 1.25;
export const BOX_KINDS = new Set(["rect", "roundrect", "ellipse", "diamond", "cylinder", "cloud"]);
export const LINE_KINDS = new Set(["line", "arrow"]);
export const SHAPE_KINDS = [...BOX_KINDS, ...LINE_KINDS];
export const MAX_LABEL_LEN = 500;
export const LABEL_INSET = 8; // board units between a box's edge and its text box
export const LABEL_PAD = 4; // white pad around a label on a line or arrow
const CLOUD_BUMPS = 9;
const CLOUD_BASE = 0.8; // bump endpoints sit on this fraction of the box's half-size

export const isBox = (kind) => BOX_KINDS.has(kind);
const round2 = (v) => Math.round(v * 100) / 100;

export function textFont(size) {
  return `${size}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
}

/** Label size follows the toolbar's width preset, like text size does. */
export function labelSize(width) {
  return { 2: 14, 4: 16, 8: 24, 16: 36 }[width] ?? 16;
}

/** A shape's box with x0 ≤ x1 and y0 ≤ y1. */
export function normBox({ x1, y1, x2, y2 }) {
  const x0 = Math.min(x1, x2);
  const y0 = Math.min(y1, y2);
  const xa = Math.max(x1, x2);
  const ya = Math.max(y1, y2);
  return { x0, y0, x1: xa, y1: ya, w: xa - x0, h: ya - y0 };
}

export function cylinderCap(h) {
  return Math.min(h * 0.15, 40);
}

/** The area a box shape's label is wrapped and centered in: {x0, y0, w, h}. */
export function textBox(shape) {
  const b = normBox(shape);
  const inset = (dx, dy, w, h) => ({
    x0: b.x0 + dx,
    y0: b.y0 + dy,
    w: Math.max(0, w),
    h: Math.max(0, h),
  });
  switch (shape.kind) {
    case "ellipse":
    case "cloud": {
      const w = b.w * Math.SQRT1_2;
      const h = b.h * Math.SQRT1_2;
      return inset((b.w - w) / 2, (b.h - h) / 2, w, h);
    }
    case "diamond":
      return inset(b.w / 4, b.h / 4, b.w / 2, b.h / 2);
    case "cylinder": {
      const cap = cylinderCap(b.h);
      return inset(LABEL_INSET, cap + LABEL_INSET, b.w - 2 * LABEL_INSET, b.h - cap - 2 * LABEL_INSET);
    }
    default:
      return inset(LABEL_INSET, LABEL_INSET, b.w - 2 * LABEL_INSET, b.h - 2 * LABEL_INSET);
  }
}

// ---------------------------------------------------------------- measuring and wrapping

let measureCtx = null;

/** Width of `text` in CSS font `font`, in board units. */
export function measureFont(font, text) {
  measureCtx ??= document.createElement("canvas").getContext("2d");
  if (measureCtx.font !== font) measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

/** Width of `text` at label/text font `size` in board units. */
export function measure(text, size) {
  return measureFont(textFont(size), text);
}

/** Split `text` into lines no wider than `maxWidth`: words first, then characters. */
export function wrapText(text, maxWidth, width) {
  const lines = [];
  for (const para of text.replaceAll("\t", "    ").split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      const candidate = line ? `${line} ${word}` : word;
      if (width(candidate) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = word;
      // A word wider than the box is broken: take the longest prefix that fits (at least one char).
      while (line.length > 1 && width(line) > maxWidth) {
        let lo = 1;
        let hi = line.length - 1;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (width(line.slice(0, mid)) <= maxWidth) lo = mid;
          else hi = mid - 1;
        }
        lines.push(line.slice(0, lo));
        line = line.slice(lo);
      }
    }
    lines.push(line);
  }
  return lines;
}

/** The wrapped label lines and their widths, cached on the shape. */
export function labelLines(shape) {
  const size = shape.label_size;
  const wrapAt = isBox(shape.kind) ? textBox(shape).w : Number.POSITIVE_INFINITY;
  const key = `${shape.label}\u0000${size}\u0000${wrapAt}`;
  if (shape._labelCache?.key === key) return shape._labelCache;
  const width = (s) => measure(s, size);
  const lines = isBox(shape.kind) ? wrapText(shape.label, wrapAt, width) : shape.label.split("\n");
  const widths = lines.map(width);
  const cache = { key, lines, widths, height: lines.length * size * TEXT_LINE_HEIGHT };
  shape._labelCache = cache;
  return cache;
}

// ---------------------------------------------------------------- attached lines (doc 17)

export const ANCHOR_DOTS = [
  [0.5, 0],
  [1, 0.5],
  [0.5, 1],
  [0, 0.5],
];

/** A line's ends as drawn: attached ends sit on their shape's outline (cached by the state). */
export function lineEnds(shape) {
  return shape._ends ?? shape;
}

/** The box shape an end is attached to, if it is on the board. */
function anchorTarget(get, anchor) {
  if (!anchor) return null;
  const obj = get(anchor.op_id);
  return obj?.type === "shape" && isBox(obj.kind) ? obj : null;
}

/** A fixed end's point, or the target's center for a floating one. */
function anchorReference(target, anchor) {
  const b = normBox(target);
  if ("fx" in anchor) return [b.x0 + anchor.fx * b.w, b.y0 + anchor.fy * b.h];
  return [b.x0 + b.w / 2, b.y0 + b.h / 2];
}

/**
 * Where an attached end is drawn: its fixed point, or where the ray from the target's center toward
 * `toward` crosses the target's outline (the server only clips to the box).
 */
export function outlinePoint(target, anchor, [tx, ty]) {
  const b = normBox(target);
  if ("fx" in anchor) return [b.x0 + anchor.fx * b.w, b.y0 + anchor.fy * b.h];
  const rx = b.w / 2;
  const ry = b.h / 2;
  const cx = b.x0 + rx;
  const cy = b.y0 + ry;
  const dx = tx - cx;
  const dy = ty - cy;
  if (tx >= b.x0 && tx <= b.x0 + b.w && ty >= b.y0 && ty <= b.y0 + b.h) return [cx, cy];
  let s;
  if (target.kind === "ellipse" || target.kind === "cloud") s = 1 / Math.hypot(dx / rx, dy / ry);
  else if (target.kind === "diamond") s = 1 / (Math.abs(dx) / rx + Math.abs(dy) / ry);
  else s = Math.min(dx ? rx / Math.abs(dx) : Infinity, dy ? ry / Math.abs(dy) : Infinity);
  if (!Number.isFinite(s)) return [cx, cy];
  return [cx + dx * s, cy + dy * s];
}

/**
 * The drawn ends of a line whose ends are attached, with `get(op_id)` looking up objects; null when
 * no end is attached to a shape that exists (it is drawn at its stored coordinates).
 */
export function attachedEnds(line, get) {
  const a = anchorTarget(get, line.start);
  const b = anchorTarget(get, line.end);
  if (!a && !b) return null;
  const refA = a ? anchorReference(a, line.start) : [line.x1, line.y1];
  const refB = b ? anchorReference(b, line.end) : [line.x2, line.y2];
  const [x1, y1] = a ? outlinePoint(a, line.start, refB) : [line.x1, line.y1];
  const [x2, y2] = b ? outlinePoint(b, line.end, refA) : [line.x2, line.y2];
  return { x1, y1, x2, y2 };
}

/** Board-space rectangle of a line's or arrow's label, including its pad, or null. */
export function lineLabelRect(shape) {
  if (!shape.label || isBox(shape.kind)) return null;
  const { widths, height } = labelLines(shape);
  const w = Math.max(...widths) + 2 * LABEL_PAD;
  const h = height + 2 * LABEL_PAD;
  const { x1, y1, x2, y2 } = lineEnds(shape);
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  return { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 };
}

// ---------------------------------------------------------------- grow to fit

/** Height of the text box of a `kind` box that is `h` tall. */
function textBoxHeight(kind, h) {
  return textBox({ kind, x1: 0, y1: 0, x2: 100, y2: h }).h;
}

/** The smallest box height whose text box fits the label, or 0 without a label. */
export function minHeightForLabel(shape) {
  if (!shape.label || !isBox(shape.kind)) return 0;
  const need = labelLines(shape).height;
  // The text-box height grows monotonically with the box height: bisect.
  let lo = 0;
  let hi = need * 4 + 200;
  while (textBoxHeight(shape.kind, hi) < need) hi *= 2;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (textBoxHeight(shape.kind, mid) >= need) hi = mid;
    else lo = mid;
  }
  return Math.ceil(hi * 100) / 100;
}

/**
 * The geometry a box shape needs so that its label fits (`changes` applied first), growing
 * downward with the top edge fixed; null if it already fits.
 */
export function grownGeometry(shape, changes = {}) {
  const next = { ...shape, ...changes };
  delete next._labelCache;
  const need = minHeightForLabel(next);
  const b = normBox(next);
  if (!need || b.h >= need) return null;
  return { x1: b.x0, y1: b.y0, x2: b.x1, y2: round2(b.y0 + need) };
}

// ---------------------------------------------------------------- drawing

function roundRectPath(ctx, x, y, w, h) {
  const r = Math.min(16, w / 2, h / 2);
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function cloudPath(ctx, b) {
  const cx = b.x0 + b.w / 2;
  const cy = b.y0 + b.h / 2;
  const rx = b.w / 2;
  const ry = b.h / 2;
  const step = (Math.PI * 2) / CLOUD_BUMPS;
  // Control points are placed so each bump's peak just reaches the box edge.
  const ctrl = 2 - CLOUD_BASE * Math.cos(step / 2);
  const at = (t, k) => [cx + Math.cos(t) * rx * k, cy + Math.sin(t) * ry * k];
  const start = -Math.PI / 2;
  ctx.moveTo(...at(start, CLOUD_BASE));
  for (let i = 0; i < CLOUD_BUMPS; i++) {
    const t = start + i * step;
    ctx.quadraticCurveTo(...at(t + step / 2, ctrl), ...at(t + step, CLOUD_BASE));
  }
  ctx.closePath();
}

/** The outline of a box shape, as a path ready to fill and stroke. */
function boxPath(ctx, kind, b) {
  const cx = b.x0 + b.w / 2;
  const cy = b.y0 + b.h / 2;
  switch (kind) {
    case "rect":
      ctx.rect(b.x0, b.y0, b.w, b.h);
      break;
    case "roundrect":
      roundRectPath(ctx, b.x0, b.y0, b.w, b.h);
      break;
    case "ellipse":
      ctx.ellipse(cx, cy, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
      break;
    case "diamond":
      ctx.moveTo(cx, b.y0);
      ctx.lineTo(b.x1, cy);
      ctx.lineTo(cx, b.y1);
      ctx.lineTo(b.x0, cy);
      ctx.closePath();
      break;
    case "cylinder": {
      // Silhouette: left side, bottom front arc, right side, top back arc.
      const ry = cylinderCap(b.h) / 2;
      const top = b.y0 + ry;
      const bottom = b.y1 - ry;
      ctx.moveTo(b.x0, top);
      ctx.lineTo(b.x0, bottom);
      ctx.ellipse(cx, bottom, b.w / 2, ry, 0, Math.PI, 0, true);
      ctx.lineTo(b.x1, top);
      ctx.ellipse(cx, top, b.w / 2, ry, 0, 0, Math.PI, true);
      ctx.closePath();
      break;
    }
    case "cloud":
      cloudPath(ctx, b);
      break;
  }
}

export function arrowHeadLength(width) {
  return Math.max(10, width * 4);
}

/** Draw a shape in board coordinates. `noLabel` hides the label (while it is being edited). */
export function drawShape(ctx, shape, { noLabel = false } = {}) {
  const { kind, color, width, fill } = shape;
  const { x1, y1, x2, y2 } = lineEnds(shape);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  if (isBox(kind)) {
    const b = normBox(shape);
    boxPath(ctx, kind, b);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    ctx.stroke();
    if (kind === "cylinder") {
      // The front half of the top ellipse.
      const ry = cylinderCap(b.h) / 2;
      ctx.beginPath();
      ctx.ellipse(b.x0 + b.w / 2, b.y0 + ry, b.w / 2, ry, 0, 0, Math.PI);
      ctx.stroke();
    }
  } else {
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    if (kind === "arrow" && (x1 !== x2 || y1 !== y2)) {
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.min(arrowHeadLength(width), Math.hypot(x2 - x1, y2 - y1) * 0.6);
      for (const side of [-1, 1]) {
        ctx.moveTo(x2, y2);
        ctx.lineTo(
          x2 - head * Math.cos(angle + (side * Math.PI) / 7),
          y2 - head * Math.sin(angle + (side * Math.PI) / 7),
        );
      }
    }
    ctx.stroke();
  }
  if (shape.label && !noLabel) drawLabel(ctx, shape);
}

function drawLabel(ctx, shape) {
  const { lines, height } = labelLines(shape);
  const size = shape.label_size;
  let cx;
  let cy;
  if (isBox(shape.kind)) {
    const tb = textBox(shape);
    cx = tb.x0 + tb.w / 2;
    cy = tb.y0 + tb.h / 2;
  } else {
    const rect = lineLabelRect(shape);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
    cx = (rect.x0 + rect.x1) / 2;
    cy = (rect.y0 + rect.y1) / 2;
  }
  ctx.save();
  ctx.fillStyle = shape.color;
  ctx.font = textFont(size);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const lineHeight = size * TEXT_LINE_HEIGHT;
  const top = cy - height / 2;
  lines.forEach((line, i) => ctx.fillText(line, cx, top + (i + 0.5) * lineHeight));
  ctx.restore();
}
