// The inline textarea editor shared by text objects and shape labels.

import { TEXT_LINE_HEIGHT, textFont } from "../shapes.js";

export const MAX_TEXT_LEN = 2000;

/**
 * An editor overlaid on the canvas at board position (x, y).
 * `onCommit(text)` is called with non-empty text (any text with `allowEmpty`); returns a promise.
 * With `escapeCommits`, Escape saves instead of cancelling. Subclasses may override `layout()`;
 * it runs from this constructor, so it may only rely on `this.app`, `this.opts` and `this.el`.
 */
export class TextEditor {
  constructor(app, opts) {
    const { x, y, size, color, text = "", onCommit, onCancel } = opts;
    this.app = app;
    this.opts = opts;
    this.x = x;
    this.y = y;
    this.size = size;
    this.onCommit = onCommit;
    this.onCancel = onCancel;
    this.done = false;
    const el = document.createElement("textarea");
    el.className = opts.className ?? "text-editor";
    el.value = text;
    el.maxLength = opts.maxLength ?? MAX_TEXT_LEN;
    el.spellcheck = false;
    el.style.color = color;
    el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") opts.escapeCommits ? this.commit() : this.cancel();
      else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) this.commit();
    });
    el.addEventListener("input", () => this.layout());
    el.addEventListener("blur", () => this.commit());
    document.body.append(el);
    this.el = el;
    this.layout();
    // Focus after the pointer event that created the editor has finished.
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    this.unfollow = app.onViewChange?.(() => this.layout());
  }

  layout() {
    const { view, renderer } = this.app;
    const [sx, sy] = view.toScreen(this.x, this.y);
    const rect = renderer.base.getBoundingClientRect();
    const px = this.size * view.scale;
    const lines = this.el.value.split("\n");
    Object.assign(this.el.style, {
      left: `${rect.left + sx}px`,
      top: `${rect.top + sy}px`,
      font: textFont(px),
      lineHeight: String(TEXT_LINE_HEIGHT),
      width: `${Math.max(2, ...lines.map((l) => l.length + 1)) * px * 0.62 + 8}px`,
      height: `${lines.length * px * TEXT_LINE_HEIGHT + 4}px`,
    });
  }

  async commit() {
    if (this.done) return;
    this.done = true;
    const text = this.el.value;
    if (!text.trim() && !this.opts.allowEmpty) {
      this.close();
      this.onCancel?.();
      return;
    }
    this.el.readOnly = true;
    await this.onCommit(text);
    this.close();
  }

  cancel() {
    if (this.done) return;
    this.done = true;
    this.close();
    this.onCancel?.();
  }

  close() {
    this.unfollow?.();
    this.el.remove();
    this.app.renderer.invalidate();
  }
}
