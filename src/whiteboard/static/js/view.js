// Board-space ↔ screen-space transform (docs/design/06-client-canvas.md).
// screen = board * scale + offset. No DOM access, so this can be unit-tested.

export const MIN_SCALE = 0.1;
export const MAX_SCALE = 10;

export class View {
  constructor() {
    this.reset();
  }

  reset() {
    this.scale = 1;
    this.x = 0;
    this.y = 0;
  }

  toBoard(sx, sy) {
    return [(sx - this.x) / this.scale, (sy - this.y) / this.scale];
  }

  toScreen(bx, by) {
    return [bx * this.scale + this.x, by * this.scale + this.y];
  }

  panBy(dx, dy) {
    this.x += dx;
    this.y += dy;
  }

  /** Zoom by `factor`, keeping the board point under (sx, sy) fixed. */
  zoomAt(sx, sy, factor) {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, this.scale * factor));
    const [bx, by] = this.toBoard(sx, sy);
    this.scale = scale;
    this.x = sx - bx * scale;
    this.y = sy - by * scale;
  }

  /** Board-space rectangle visible in a viewport of w×h CSS pixels. */
  visibleRect(w, h) {
    const [x0, y0] = this.toBoard(0, 0);
    const [x1, y1] = this.toBoard(w, h);
    return { x0, y0, x1, y1 };
  }

  /**
   * Fit a board-space rectangle into the viewport, centered, leaving `margin` CSS pixels
   * on each side (more at the top for the toolbar) and zooming in no further than `maxScale`.
   */
  fit(rect, w, h, { margin = 40, top = 72, maxScale = 2 } = {}) {
    const bw = Math.max(rect.x1 - rect.x0, 1);
    const bh = Math.max(rect.y1 - rect.y0, 1);
    const availW = Math.max(w - 2 * margin, 1);
    const availH = Math.max(h - top - margin, 1);
    const scale = Math.min(availW / bw, availH / bh, maxScale);
    this.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
    this.x = w / 2 - ((rect.x0 + rect.x1) / 2) * this.scale;
    this.y = top + availH / 2 - ((rect.y0 + rect.y1) / 2) * this.scale;
  }
}
