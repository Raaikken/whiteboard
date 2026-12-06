// Board page bootstrap: wires state, view, renderer, network and tools together.

import { Presence, displayName } from "./cursors.js";
import { ASYNCAPI_EXPORT_ENABLED, openExportDialog, pickImportFile } from "./asyncapi-ui.js";
import { exportJson, exportMarkdown, exportPng } from "./export.js";
import { History } from "./history.js";
import { Net } from "./net.js";
import { topObjectAt } from "./geometry.js";
import { Renderer } from "./render.js";
import { SHAPE_KINDS, isBox } from "./shapes.js";
import { BoardState, contentBox } from "./state.js";
import { Tools } from "./tools.js";
import { EraserTool } from "./tools/eraser.js";
import { SelectTool } from "./tools/select.js";
import { ShapeTool } from "./tools/shape.js";
import { boxShapeAt, editLabel } from "./tools/label.js";
import { MqttTool, editMqtt, openEditor } from "./tools/mqtt.js";
import { TextTool, editText, textAt } from "./tools/text.js";
import { errorText, setStatus, toast } from "./ui.js";
import { View } from "./view.js";

const COLORS = ["#1e1e1e", "#e03131", "#2f9e44", "#1971c2", "#f08c00", "#9c36b5", "#868e96"];
const WIDTHS = [2, 4, 8, 16];

const body = document.body;
const app = {
  boardId: body.dataset.boardId,
  state: new BoardState(),
  view: new View(),
  style: { color: COLORS[0], width: WIDTHS[1], fill: false },
  onPointerMove: null,
};
window.whiteboard = app; // handy for debugging and end-to-end tests

app.renderer = new Renderer(
  document.getElementById("base"),
  document.getElementById("overlay"),
  app.view,
  app.state,
);

let firstSnapshot = true;
app.net = new Net({
  boardId: app.boardId,
  version: Number(body.dataset.protocolVersion),
  name: () => localStorage.getItem("whiteboard.name") || "",
  onStatus: setStatus,
  onSnapshot(snapshot) {
    app.tools.reset();
    app.state.load(snapshot);
    app.presence.load(snapshot);
    updateNameButton();
    if (firstSnapshot) {
      firstSnapshot = false;
      // Only zoom out on first load, so the whole board is visible without enlarging it.
      const box = contentBox(app.state.objects);
      if (box) app.view.fit(box, app.renderer.width, app.renderer.height, { maxScale: 1 });
    }
    app.renderer.invalidate();
    app.onSnapshot?.(snapshot);
    notifyStateChange();
  },
  onOp(event, op) {
    const result = app.state.applyOp(event, op);
    // After a clear, old entries would only bring back fragments (docs/design/16-undo-redo.md).
    if (result === "applied" && event === "clear") app.history.clear();
    if (result === "gap") {
      // Missed an op: get a fresh snapshot (docs/design/05-join-and-sync.md).
      app.net.join();
      return;
    }
    if (result === "applied") {
      app.renderer.invalidate();
      app.onOp?.(event, op);
      notifyStateChange();
    }
  },
  onError(err) {
    if (err.code === "protocol_version") toast(errorText(err), 60_000);
  },
});

// Listeners for any change to the board state (an op or a snapshot), e.g. open editors.
const stateListeners = new Set();
function notifyStateChange() {
  for (const fn of [...stateListeners]) fn();
}
app.onStateChange = (fn) => {
  stateListeners.add(fn);
  return () => stateListeners.delete(fn);
};

// ---------------------------------------------------------------- undo and redo

const undoButton = document.getElementById("undo");
const redoButton = document.getElementById("redo");
app.history = new History({
  request: (event, payload) => app.net.request(event, payload),
  objects: () => app.state.objects,
  notify: (message) => toast(message),
  describe: errorText,
  onChange() {
    undoButton.disabled = !app.history.canUndo || app.history.busy;
    redoButton.disabled = !app.history.canRedo || app.history.busy;
  },
});
undoButton.addEventListener("click", () => app.history.undo());
redoButton.addEventListener("click", () => app.history.redo());

app.tools = new Tools(app, document.getElementById("overlay"));
app.presence = new Presence(app);
Object.defineProperty(app, "users", { get: () => app.presence.users });
app.onPointerMove = (pos) => app.presence.pointer(pos);
for (const kind of SHAPE_KINDS) {
  app.tools.register(kind, new ShapeTool(app, kind));
}
app.tools.register("text", new TextTool(app));
app.tools.register("mqtt", new MqttTool(app));
app.mqttEditor = openEditor; // for end-to-end tests
app.tools.register("eraser", new EraserTool(app));
const selectTool = new SelectTool(app);
app.tools.register("select", selectTool);
app.select = selectTool;

// Toolbar style changes restyle the selection when the select tool is active.
app.onStyle = (change) => {
  if (app.tools.name === "select") selectTool.applyStyle(change);
};
app.onOp = () => selectTool.prune();
app.onSnapshot = () => selectTool.prune();

/** Open the text or label editor for an object, if it has one. Returns true if it did. */
function editObject(obj) {
  if (!obj || !app.net.connected) return false;
  if (obj.type === "text") editText(app, obj);
  else if (obj.type === "shape") editLabel(app, obj);
  else if (obj.type === "mqtt") editMqtt(app, { card: obj });
  else return false;
  return true;
}

// Double-click text or a shape with the select tool to edit its text or label.
const overlay = document.getElementById("overlay");
overlay.addEventListener("dblclick", (e) => {
  if (app.tools.name !== "select" || !app.net.connected) return;
  const r = overlay.getBoundingClientRect();
  const [x, y] = app.view.toBoard(e.clientX - r.left, e.clientY - r.top);
  // Inside an unfilled, unlabeled box counts too: that's where its label will go.
  const obj =
    textAt(app, x, y) ??
    topObjectAt(app.state.objects, x, y, 5 / app.view.scale, (o) => o.type !== "shape" && o.type !== "mqtt") ??
    boxShapeAt(app, x, y);
  if (obj) {
    selectTool.select([]);
    editObject(obj);
  }
});

// ---------------------------------------------------------------- toolbar

const toolButtons = [...document.querySelectorAll("#tools > [data-tool]")];
for (const button of toolButtons) {
  button.addEventListener("click", () => app.tools.select(button.dataset.tool));
}
app.tools.onSelect((name) => {
  for (const button of toolButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.tool === name));
  }
  if (SHAPE_KINDS.includes(name)) showShapeKind(name);
  shapeButton.setAttribute("aria-pressed", String(SHAPE_KINDS.includes(name)));
  setShapeMenu(false);
});

// The shape flyout (docs/design/13-shapes-and-labels.md): the button shows the last kind used.
// Clicking it picks that kind and opens the menu; with the select tool and shapes selected, the
// menu changes the kind of the selection instead.
const shapeButton = document.getElementById("shape-button");
const shapeMenu = document.getElementById("shape-menu");
function setShapeMenu(open) {
  shapeMenu.hidden = !open;
  shapeButton.setAttribute("aria-expanded", String(open));
}
function showShapeKind(kind) {
  const item = shapeMenu.querySelector(`[data-kind="${kind}"]`);
  shapeButton.dataset.tool = kind;
  shapeButton.querySelector("svg").innerHTML = item.querySelector("svg").innerHTML;
  shapeButton.title = `${item.title} · click again for all shapes`;
}
const selectedShapes = () =>
  [...selectTool.selection].some((id) => app.state.objects.get(id)?.type === "shape");
shapeButton.addEventListener("click", (e) => {
  e.stopPropagation();
  const editing = app.tools.name === "select" && selectedShapes();
  if (!editing && app.tools.name !== shapeButton.dataset.tool) {
    app.tools.select(shapeButton.dataset.tool);
  }
  setShapeMenu(shapeMenu.hidden);
});
shapeMenu.addEventListener("click", (e) => {
  const kind = e.target.closest("[data-kind]")?.dataset.kind;
  if (!kind) return;
  setShapeMenu(false);
  if (app.tools.name === "select" && selectedShapes()) {
    if (!selectTool.changeKind(kind)) {
      toast(isBox(kind) ? "Only box shapes can become that shape" : "Only lines can become arrows or lines");
    }
    return;
  }
  app.tools.select(kind);
});
document.addEventListener("pointerdown", (e) => {
  if (!shapeMenu.hidden && !e.target.closest("#shape-wrap")) setShapeMenu(false);
});

function swatches(container, values, render, onPick, isActive) {
  const buttons = values.map((value) => {
    const button = document.createElement("button");
    button.append(render(value));
    button.addEventListener("click", () => {
      onPick(value);
      refresh();
    });
    container.append(button);
    return button;
  });
  const refresh = () =>
    buttons.forEach((button, i) => button.setAttribute("aria-pressed", String(isActive(values[i]))));
  refresh();
  return refresh;
}

app.refreshColors = swatches(
  document.getElementById("colors"),
  COLORS,
  (color) => {
    const dot = document.createElement("span");
    dot.className = "swatch";
    dot.style.background = color;
    dot.title = color;
    return dot;
  },
  (color) => {
    app.style.color = color;
    app.onStyle?.({ color });
  },
  (color) => app.style.color === color,
);

app.refreshWidths = swatches(
  document.getElementById("widths"),
  WIDTHS,
  (width) => {
    const dot = document.createElement("span");
    dot.className = "width-dot";
    const size = Math.min(4 + width, 18);
    dot.style.width = dot.style.height = `${size}px`;
    dot.title = `Width ${width}`;
    return dot;
  },
  (width) => {
    app.style.width = width;
    app.onStyle?.({ width });
  },
  (width) => app.style.width === width,
);

// ---------------------------------------------------------------- keyboard and view

const SHORTCUTS = {
  v: "select",
  p: "pen",
  r: "rect",
  o: "ellipse",
  l: "line",
  a: "arrow",
  t: "text",
  m: "mqtt",
  e: "eraser",
  h: "pan",
};
app.shortcuts = SHORTCUTS;

function isTyping(e) {
  const t = e.target;
  return t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable;
}

window.addEventListener("keydown", (e) => {
  if (isTyping(e)) return;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === "z" || (key === "y" && !e.shiftKey))) {
    e.preventDefault();
    if (app.tools.busy) return; // a drag or stroke is in progress
    if (key === "y" || e.shiftKey) app.history.redo();
    else app.history.undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === "0") {
    e.preventDefault();
    app.view.reset();
    app.renderer.invalidate();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "d" && app.tools.name === "select") {
    e.preventDefault(); // the browser's bookmark shortcut
    selectTool.duplicate();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "e") {
    e.preventDefault();
    setExportMenu(exportMenu.hidden);
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "!" || (e.shiftKey && e.code === "Digit1")) {
    zoomToFit();
    return;
  }
  if (e.key.toLowerCase() === "f") {
    toggleFill();
    return;
  }
  if (e.key === " ") {
    e.preventDefault();
    app.tools.spaceHeld = true;
    app.tools.updateCursor();
    return;
  }
  if (e.key === "Escape" && !exportMenu.hidden) {
    setExportMenu(false);
    return;
  }
  if (e.key === "Escape" && !shapeMenu.hidden) {
    setShapeMenu(false);
    return;
  }
  if (app.tools.name === "select") {
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      selectTool.deleteSelection();
      return;
    }
    if (e.key === "Escape") {
      selectTool.select([]);
      return;
    }
    if (e.key === "Enter" && selectTool.selection.size === 1) {
      // Enter edits the text or label of the one selected object.
      const obj = app.state.objects.get([...selectTool.selection][0]);
      if (editObject(obj)) {
        e.preventDefault();
        selectTool.select([]);
      }
      return;
    }
  }
  const tool = SHORTCUTS[e.key.toLowerCase()];
  if (tool) app.tools.select(tool);
});

window.addEventListener("keyup", (e) => {
  if (e.key === " ") {
    app.tools.spaceHeld = false;
    app.tools.updateCursor();
  }
});

window.addEventListener("resize", () => app.renderer.resize());
matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener?.("change", () =>
  app.renderer.resize(),
);

// ---------------------------------------------------------------- fill, fit, clear

const fillButton = document.getElementById("fill");
function toggleFill() {
  app.style.fill = !app.style.fill;
  fillButton.setAttribute("aria-pressed", String(app.style.fill));
  app.onStyle?.({ fill: app.style.fill });
}
fillButton.addEventListener("click", toggleFill);

function zoomToFit() {
  const box = contentBox(app.state.objects);
  if (box) app.view.fit(box, app.renderer.width, app.renderer.height);
  else app.view.reset();
  app.renderer.invalidate();
}
app.zoomToFit = zoomToFit;
document.getElementById("fit").addEventListener("click", zoomToFit);

async function clearBoard() {
  const others = app.users ? app.users.size - 1 : 0;
  const who = others > 0 ? ` ${others} other ${others === 1 ? "person is" : "people are"} here.` : "";
  if (!confirm(`Clear the whole board for everyone?${who}`)) return;
  const ack = await app.net.request("clear", {});
  if (ack.error) toast(errorText(ack));
}
document.getElementById("clear").addEventListener("click", clearBoard);

// ---------------------------------------------------------------- export

const exportButton = document.getElementById("export");
const exportMenu = document.getElementById("export-menu");
function setExportMenu(open) {
  exportMenu.hidden = !open;
  exportButton.setAttribute("aria-expanded", String(open));
}
exportButton.addEventListener("click", (e) => {
  e.stopPropagation();
  setExportMenu(exportMenu.hidden);
});
document.addEventListener("pointerdown", (e) => {
  if (!exportMenu.hidden && !e.target.closest(".menu-wrap")) setExportMenu(false);
});
exportMenu.querySelector("[data-export=asyncapi]").hidden = !ASYNCAPI_EXPORT_ENABLED;
exportMenu.addEventListener("click", (e) => {
  const what = e.target.closest("[data-export]")?.dataset.export;
  if (!what) return;
  setExportMenu(false);
  if (what === "json") exportJson(app);
  else if (what === "mqtt") exportMarkdown(app);
  else if (what === "asyncapi") {
    if (ASYNCAPI_EXPORT_ENABLED) openExportDialog(app);
  }
  else if (what === "asyncapi-import") pickImportFile(app);
  else exportPng(app, what).catch(() => {});
});
app.exportPng = (what) => exportPng(app, what);

// ---------------------------------------------------------------- name

const NAME_KEY = "whiteboard.name";
const nameButton = document.getElementById("name");
function updateNameButton() {
  const me = app.presence.me;
  nameButton.textContent = me?.name ? displayName(me) : "Set name";
  nameButton.style.borderColor = me?.color || "";
}
nameButton.addEventListener("click", () => {
  const current = localStorage.getItem(NAME_KEY) || "";
  const name = prompt("Your name, shown to others on this board:", current);
  if (name === null) return;
  localStorage.setItem(NAME_KEY, name.trim().slice(0, 32));
  app.net.join(); // rejoin with the new name
});

// ---------------------------------------------------------------- view changes

const viewListeners = new Set();
app.onViewChange = (fn) => {
  viewListeners.add(fn);
  return () => viewListeners.delete(fn);
};

const zoomLabel = document.getElementById("zoom");
zoomLabel.addEventListener("click", () => {
  app.view.reset();
  app.renderer.invalidate();
});
let shownView = "";
app.renderer.onFrame = () => {
  const { scale, x, y } = app.view;
  const key = `${scale} ${x} ${y}`;
  if (key === shownView) return;
  shownView = key;
  zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  for (const fn of viewListeners) fn();
};

app.tools.select("pen");
