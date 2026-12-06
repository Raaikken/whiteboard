// Shape labels (docs/design/13-shapes-and-labels.md): an inline editor over the shape's text box.
// Saving sends the label and, when the label no longer fits, the grown geometry in one update.

import {
  MAX_LABEL_LEN,
  TEXT_LINE_HEIGHT,
  grownGeometry,
  isBox,
  measure,
  normBox,
  textBox,
  textFont,
  wrapText,
} from "../shapes.js";
import { errorText, toast } from "../ui.js";
import { TextEditor } from "./editor.js";

class LabelEditor extends TextEditor {
  /** Cover the label area of the live shape: its text box, or the midpoint of a line. */
  layout() {
    const { app, el } = this;
    const obj = app.state.objects.get(this.opts.opId);
    if (!obj) return;
    const size = obj.label_size;
    const width = (s) => measure(s, size);
    const lineHeight = size * TEXT_LINE_HEIGHT;
    const value = el.value || " ";
    let cx;
    let cy;
    let w;
    let lines;
    if (isBox(obj.kind)) {
      const tb = textBox(obj);
      w = Math.max(tb.w, size);
      lines = wrapText(value, w, width).length;
      cx = tb.x0 + tb.w / 2;
      cy = tb.y0 + tb.h / 2;
    } else {
      const rows = value.split("\n");
      w = Math.max(...rows.map(width)) + size;
      lines = rows.length;
      cx = (obj.x1 + obj.x2) / 2;
      cy = (obj.y1 + obj.y2) / 2;
    }
    const h = lines * lineHeight;
    const { view, renderer } = app;
    const [sx, sy] = view.toScreen(cx - w / 2, cy - h / 2);
    const rect = renderer.base.getBoundingClientRect();
    Object.assign(el.style, {
      left: `${rect.left + sx}px`,
      top: `${rect.top + sy}px`,
      width: `${w * view.scale}px`,
      height: `${h * view.scale}px`,
      font: textFont(size * view.scale),
      lineHeight: String(TEXT_LINE_HEIGHT),
      color: obj.color,
    });
  }
}

/** Open the label editor on a shape; returns the editor. */
export function editLabel(app, shape) {
  const id = shape.op_id;
  const { renderer } = app;
  renderer.hiddenLabels.add(id);
  renderer.invalidate();
  let unwatch = null;
  const done = () => {
    unwatch?.();
    renderer.hiddenLabels.delete(id);
    renderer.invalidate();
  };
  const editor = new LabelEditor(app, {
    opId: id,
    x: 0,
    y: 0,
    size: shape.label_size,
    color: shape.color,
    text: shape.label,
    className: "text-editor label-editor",
    maxLength: MAX_LABEL_LEN,
    allowEmpty: true,
    escapeCommits: true,
    onCommit: async (text) => {
      const current = app.state.objects.get(id);
      const label = text.trim() ? text : "";
      if (current && label !== current.label) {
        const geometry = grownGeometry(current, { label }) ?? {};
        const before = app.history.capture([id], ["label", ...Object.keys(geometry)]);
        const ack = await app.net.request("update", { op_ids: [id], label, ...geometry });
        if (ack.error) toast(errorText(ack));
        else app.history.commit(before);
      }
      done();
    },
    onCancel: done,
  });
  // Follow the shape when it moves or changes; close if someone erases it.
  unwatch = app.onStateChange?.(() => {
    if (editor.done) return;
    if (app.state.objects.has(id)) {
      editor.layout();
    } else {
      toast("The shape you were labeling was removed");
      editor.cancel();
    }
  });
  return editor;
}

/** The topmost box shape whose box contains (x, y), or null. */
export function boxShapeAt(app, x, y) {
  const all = [...app.state.objects.values()];
  for (let i = all.length - 1; i >= 0; i--) {
    const obj = all[i];
    if (obj.type !== "shape" || !isBox(obj.kind)) continue;
    const b = normBox(obj);
    if (x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1) return obj;
  }
  return null;
}
