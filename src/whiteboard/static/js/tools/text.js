// Text: click to place an inline editor; Ctrl+Enter or clicking elsewhere commits, Escape cancels.

import { topObjectAt } from "../geometry.js";
import { TEXT_LINE_HEIGHT } from "../shapes.js";
import { errorText, toast } from "../ui.js";
import { TextEditor } from "./editor.js";
import { boxShapeAt, editLabel } from "./label.js";

export { MAX_TEXT_LEN, TextEditor } from "./editor.js";

const round2 = (v) => Math.round(v * 100) / 100;

/** Text size follows the width preset (docs/design/06-client-canvas.md). */
export function textSize(width) {
  return { 2: 16, 4: 24, 8: 36, 16: 56 }[width] ?? 24;
}

/** Open an inline editor on an existing text object; sends `update {text}` on commit. */
export function editText(app, obj) {
  app.renderer.hidden.add(obj.op_id);
  app.renderer.invalidate();
  const done = () => {
    app.renderer.hidden.delete(obj.op_id);
    app.renderer.invalidate();
  };
  return new TextEditor(app, {
    x: obj.x,
    y: obj.y,
    size: obj.size,
    color: obj.color,
    text: obj.text,
    onCommit: async (text) => {
      if (text !== obj.text) {
        const before = app.history.capture([obj.op_id], ["text"]);
        const ack = await app.net.request("update", { op_ids: [obj.op_id], text });
        if (ack.error) toast(errorText(ack));
        else app.history.commit(before);
      }
      done();
    },
    onCancel: done,
  });
}

/** The topmost text object at board position (x, y), or null. */
export function textAt(app, x, y) {
  const obj = topObjectAt(app.state.objects, x, y, 4 / app.view.scale, (o) => o.type !== "text");
  return obj;
}

export class TextTool {
  constructor(app) {
    this.app = app;
    this.cursor = "text";
    this.editor = null;
  }

  down(e, [x, y]) {
    if (this.editor && !this.editor.done) {
      // Clicking elsewhere commits the open editor (via blur) instead of opening another.
      this.editor.el.blur();
      return;
    }
    const { app } = this;
    const existing = textAt(app, x, y);
    if (existing) {
      // Clicking existing text edits it instead of starting a new one.
      this.editor = editText(app, existing);
      return;
    }
    const shape = boxShapeAt(app, x, y);
    if (shape) {
      // Clicking inside a box shape edits its label (docs/design/13-shapes-and-labels.md).
      this.editor = editLabel(app, shape);
      return;
    }
    const size = textSize(app.style.width);
    const color = app.style.color;
    // Center the first line's x-height on the click.
    const pos = { x: round2(x), y: round2(y - (size * TEXT_LINE_HEIGHT) / 2) };
    this.editor = new TextEditor(app, {
      ...pos,
      size,
      color,
      onCommit: async (text) => {
        const ack = await app.net.request("text", { ...pos, text, size, color });
        if (ack.error) toast(errorText(ack));
        else app.history.create([ack.op_id]);
      },
    });
  }

  move() {}

  up() {}

  deactivate() {
    this.editor?.commit();
  }
}
