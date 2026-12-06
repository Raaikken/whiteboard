#!/usr/bin/env node
// End-to-end check of the browser client: starts the server on a temp DB, opens two
// headless Chromium tabs on the same board and drives them over the Chrome DevTools
// Protocol. Needs Node 22+ (global WebSocket) and Chromium. Not part of `just check`.
//
//   node scripts/e2e.mjs [--python .venv/bin/python] [--chromium chromium] [--headed]

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const { values: args } = parseArgs({
  options: {
    python: { type: "string", default: ".venv/bin/python" },
    chromium: { type: "string", default: "chromium" },
    headed: { type: "boolean", default: false },
    only: { type: "string" },
  },
});

const PORT = 5600 + Math.floor(Math.random() * 300);
const CDP_PORT = PORT + 1000;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), "wb-e2e-"));
const children = [];

// ---------------------------------------------------------------- processes

function startServer() {
  const proc = spawn(args.python, ["-m", "whiteboard"], {
    env: {
      ...process.env,
      WHITEBOARD_PORT: String(PORT),
      WHITEBOARD_HOST: "127.0.0.1",
      WHITEBOARD_DB: join(tmp, "e2e.db"),
      SECRET_KEY: "e2e",
      WHITEBOARD_LOG_LEVEL: "WARNING",
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.push(proc);
  return proc;
}

async function stopServer(proc) {
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  proc.kill("SIGTERM");
  return exited;
}

async function waitFor(fn, what, timeout = 10_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what} (last: ${last})`);
}

async function waitForHttp(url) {
  return waitFor(async () => (await fetch(url)).ok, url);
}

// ---------------------------------------------------------------- CDP

class Browser {
  static async launch() {
    const flags = [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${join(tmp, "chrome")}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--window-size=1200,800",
      "--force-device-scale-factor=1",
      "about:blank",
    ];
    if (!args.headed) flags.unshift("--headless=new");
    const proc = spawn(args.chromium, flags, { stdio: "ignore" });
    children.push(proc);
    const version = await waitFor(
      async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(),
      "chromium",
    );
    const browser = new Browser(new WebSocket(version.webSocketDebuggerUrl));
    await new Promise((resolve, reject) => {
      browser.ws.onopen = resolve;
      browser.ws.onerror = reject;
    });
    return browser;
  }

  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.onmessage = (msg) => {
      const data = JSON.parse(msg.data);
      if (data.id && this.pending.has(data.id)) {
        const { resolve, reject } = this.pending.get(data.id);
        this.pending.delete(data.id);
        data.error ? reject(new Error(data.error.message)) : resolve(data.result);
      } else if (data.method) {
        for (const fn of this.listeners) fn(data);
      }
    };
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  async newPage(url) {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(this, sessionId);
    await page.send("Runtime.enable");
    await page.send("Page.enable");
    this.listeners.push((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === "Runtime.exceptionThrown") {
        page.errors.push(msg.params.exceptionDetails.exception?.description);
      }
      if (msg.method === "Page.javascriptDialogOpening") {
        page.dialogs.push(msg.params.message);
        page.send("Page.handleJavaScriptDialog", {
          accept: page.acceptDialogs,
          promptText: page.promptAnswer ?? "",
        });
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        page.errors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
      }
    });
    await page.goto(url);
    return page;
  }
}

class Page {
  constructor(browser, sessionId) {
    this.browser = browser;
    this.sessionId = sessionId;
    this.errors = [];
    this.dialogs = [];
    this.acceptDialogs = true;
  }

  send(method, params) {
    return this.browser.send(method, params, this.sessionId);
  }

  async goto(url) {
    await this.send("Page.navigate", { url });
    await waitFor(() => this.eval("document.readyState === 'complete'"), `load ${url}`);
  }

  async reload() {
    await this.send("Page.reload");
    await sleep(200);
    await waitFor(() => this.eval("document.readyState === 'complete'"), "reload");
  }

  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || expression);
    }
    return result.result.value;
  }

  async ready() {
    await waitFor(() => this.eval("window.whiteboard?.net.connected === true"), "board ready");
  }

  /** Background tabs pause animation frames and throttle timers, like a real browser. */
  front() {
    return this.send("Page.bringToFront");
  }

  mouse(type, x, y, extra = {}) {
    return this.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
      ...extra,
    });
  }

  async drag(points, { step = 16, button = "left" } = {}) {
    const buttons = button === "middle" ? 4 : 1;
    await this.front();
    const [x0, y0] = points[0];
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0, y: y0 });
    await this.mouse("mousePressed", x0, y0, { button, buttons });
    for (const [x, y] of points.slice(1)) {
      await this.mouse("mouseMoved", x, y, { button, buttons });
      await sleep(step);
    }
    const [xn, yn] = points[points.length - 1];
    await this.mouse("mouseReleased", xn, yn, { button, buttons: 0 });
  }

  click(x, y) {
    return this.drag([[x, y]]);
  }

  async dblclick(x, y) {
    await this.front();
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    for (const clickCount of [1, 2]) {
      await this.mouse("mousePressed", x, y, { clickCount });
      await this.mouse("mouseReleased", x, y, { clickCount, buttons: 0 });
    }
  }

  async key(key, { code, modifiers = 0, text } = {}) {
    await this.front();
    const base = { key, code: code || key, modifiers, windowsVirtualKeyCode: keyCode(key) };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", text, ...base });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  async type(text) {
    await this.front();
    return this.send("Input.insertText", { text });
  }

  /** Alpha of the base canvas at a CSS-pixel position (devicePixelRatio is forced to 1). */
  async pixel(x, y, canvas = "base") {
    await this.settle();
    return this.eval(
      `document.getElementById("${canvas}").getContext("2d").getImageData(${x}, ${y}, 1, 1).data[3]`,
    );
  }

  async settle() {
    await this.front();
    // Two animation frames: state applied and canvas redrawn.
    await this.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }
}

function keyCode(key) {
  const named = { Enter: 13, Escape: 27, Delete: 46, Backspace: 8, " ": 32 };
  return named[key] ?? key.toUpperCase().charCodeAt(0);
}

function line(x0, y0, x1, y1, n = 20) {
  return Array.from({ length: n + 1 }, (_, i) => [x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n]);
}

function assert(cond, message) {
  if (!cond) throw new Error(`assertion failed: ${message}`);
}

function eq(a, b, message) {
  const ja = JSON.stringify(a);
  const jb = JSON.stringify(b);
  assert(ja === jb, `${message}\n  got:      ${ja}\n  expected: ${jb}`);
}

// Objects without client-side caches (keys starting with "_").
const OBJECTS =
  "[...whiteboard.state.objects.values()].map(o => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_'))))";
const STATE = `({seq: whiteboard.state.seq, objects: ${OBJECTS}})`;

// True when a page has no local work in flight (previews, hidden objects, pending moves).
const SETTLED =
  "whiteboard.renderer.hidden.size === 0 && whiteboard.renderer.hiddenLabels.size === 0 && " +
  "whiteboard.tools.local.size === 0 && !whiteboard.select?.pendingMove && " +
  "!whiteboard.net.pending && !whiteboard.history?.busy && " +
  "!whiteboard.select?.resize && !whiteboard.select?.pendingResize";

/**
 * Wait until every page has settled and all hold the same seq and objects
 * (the stream is eventually consistent).
 */
async function converge(pages, what = "pages converge") {
  let states;
  await waitFor(async () => {
    const settled = await Promise.all(pages.map((p) => p.eval(SETTLED)));
    if (!settled.every(Boolean)) return false;
    states = await Promise.all(pages.map((p) => p.eval(STATE)));
    return states.every((s) => JSON.stringify(s) === JSON.stringify(states[0]));
  }, what).catch((e) => {
    throw new Error(`${e.message}\n  ${states?.map((s) => JSON.stringify(s)).join("\n  ")}`);
  });
  return states[0];
}

// ---------------------------------------------------------------- scenarios

const scenarios = {};

scenarios["strokes sync between two tabs"] = async ({ open }) => {
  const [a, b] = await open("sync-strokes", 2);
  await a.drag(line(200, 300, 500, 300));
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 1, "stroke on B");
  await waitFor(
    async () => (await b.eval(`${OBJECTS}[0].open`)) === false,
    "stroke closed on B",
  );
  await converge([a, b]);
  const objectsA = await a.eval(OBJECTS);
  const objectsB = await b.eval(OBJECTS);
  eq(objectsB, objectsA, "both tabs hold the same objects");
  eq(objectsB[0].points.at(-1), [500, 300], "the release point ends the stroke");
  assert(objectsB[0].points.length >= 15, `stroke has points (${objectsB[0].points.length})`);
  await b.settle();
  // The board is fitted to the content on first load only, so B shows A's coordinates.
  assert((await b.pixel(350, 300)) > 0, "stroke is rendered on B");
  assert((await a.pixel(350, 300)) > 0, "stroke is rendered on A");
  assert((await b.pixel(362, 338)) === 0, "nothing rendered off the stroke (between grid dots)");
  eq(await a.eval("whiteboard.renderer.hidden.size"), 0, "A's local preview handed over");
};

scenarios["late joiner and reload get the snapshot"] = async ({ open, browser }) => {
  const [a] = await open("late-join", 1);
  await a.drag(line(100, 100, 300, 200));
  await a.drag(line(100, 400, 300, 400));
  await waitFor(async () => (await a.eval(`${OBJECTS}.filter(o => !o.open).length`)) === 2, "2 strokes");
  const late = await browser.newPage(`${BASE}/b/late-join`);
  await late.ready();
  await converge([a, late], "late joiner matches");
  await a.reload();
  await a.ready();
  eq((await a.eval(OBJECTS)).length, 2, "reload keeps strokes");
};

scenarios["pan and zoom are local to each tab"] = async ({ open }) => {
  const [a, b] = await open("pan-zoom", 2);
  await a.key("h");
  await a.drag(line(600, 400, 700, 450, 5));
  const view = await a.eval("({x: whiteboard.view.x, y: whiteboard.view.y})");
  assert(view.x > 50 && view.y > 20, `A panned (${JSON.stringify(view)})`);
  eq(await b.eval("whiteboard.view.x"), 0, "B did not pan");
  eq(await a.eval("whiteboard.state.objects.size"), 0, "panning drew nothing");
  await a.front();
  await a.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 600, y: 400, deltaX: 0, deltaY: -300 });
  await a.settle();
  assert((await a.eval("whiteboard.view.scale")) > 1.2, "wheel zooms in");
  await a.key("0", { code: "Digit0", modifiers: 2 });
  eq(await a.eval("whiteboard.view.scale"), 1, "Ctrl+0 resets the view");
  // Drawing while zoomed stores board coordinates, not screen pixels.
  await a.key("p");
  await a.eval("whiteboard.view.zoomAt(0, 0, 2); whiteboard.renderer.invalidate()");
  await a.drag(line(200, 200, 400, 200, 10));
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 1, "stroke on B");
  const [first] = (await b.eval(OBJECTS))[0].points;
  eq(first, [100, 100], "board coordinates are screen / scale");
};

scenarios["seq gap triggers a resync"] = async ({ open }) => {
  const [a, b] = await open("gap", 2);
  await a.drag(line(100, 100, 200, 100, 5));
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 1, "first stroke");
  // Pretend B missed an op: its next op will look like a gap.
  await b.eval("whiteboard.state.seq -= 1");
  await a.drag(line(100, 200, 200, 200, 5));
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 2, "resynced");
  await converge([a, b]);
};

scenarios["board survives a server restart"] = async ({ open, restartServer }) => {
  const [a, b] = await open("restart", 2);
  await a.drag(line(100, 150, 400, 250));
  const before = await converge([a, b]);
  eq(before.objects.length, 1, "one stroke before restart");
  await restartServer();
  // Both tabs reconnect on their own and re-join.
  await a.ready();
  await b.ready();
  const after = await converge([a, b], "tabs resync after restart");
  eq(after, before, "same board after restart");
  await a.drag(line(100, 350, 400, 350));
  const next = await converge([a, b]);
  eq(next.objects.length, 2, "drawing continues after restart");
  assert(next.seq > before.seq, "seq continues from the database");
  const index = await (await fetch(`${BASE}/`)).text();
  assert(index.includes('href="/b/restart"'), "index lists the board");
};

scenarios["shapes and text sync"] = async ({ open }) => {
  const [a, b] = await open("shapes-text", 2);
  await a.key("r");
  await a.drag(line(100, 100, 300, 200, 5));
  await a.key("o");
  await a.key("f"); // fill on
  await a.drag(line(400, 100, 600, 250, 5));
  await a.key("f"); // fill off
  await a.key("l");
  await a.drag(line(100, 300, 300, 400, 5));
  await a.key("a");
  await a.drag(line(400, 300, 600, 400, 5));
  // A click without a drag makes no shape.
  await a.key("r");
  await a.click(700, 500);
  await a.key("t");
  await a.click(150, 520);
  await waitFor(() => a.eval("document.activeElement?.className === 'text-editor'"), "text editor");
  await a.type("Hello\nboard");
  await a.key("Enter", { modifiers: 2 });
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 5, "5 objects on B");
  const { objects } = await converge([a, b]);
  eq(
    objects.map((o) => o.kind || o.type),
    ["rect", "ellipse", "line", "arrow", "text"],
    "object kinds in z-order",
  );
  eq([objects[0].x1, objects[0].y1, objects[0].x2, objects[0].y2], [100, 100, 300, 200], "rect corners");
  eq(objects[1].fill, "#c7c7c7", "ellipse filled with a tint of the color");
  eq(objects[0].fill, null, "rect not filled");
  eq(objects[4].text, "Hello\nboard", "text content");
  eq(await a.eval("document.querySelectorAll('.text-editor').length"), 0, "editor closed");
  assert((await b.pixel(500, 175)) > 0, "filled ellipse rendered inside on B");
  assert((await b.pixel(200, 175)) === 0, "unfilled rect is empty inside on B");
  assert((await b.pixel(100, 150)) > 0, "rect outline rendered on B");
};

scenarios["eraser removes whole objects"] = async ({ open }) => {
  const [a, b] = await open("eraser", 2);
  await a.drag(line(100, 100, 500, 100));
  await a.key("r");
  await a.drag(line(100, 200, 300, 300, 5));
  await a.drag(line(400, 200, 500, 300, 5));
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 3, "3 objects");
  await a.key("e");
  // Cross the stroke and the first rectangle's right edge, missing the second rectangle.
  await a.drag(line(250, 60, 300, 250, 10));
  const { objects } = await converge([a, b]);
  eq(objects.map((o) => o.kind || o.type), ["rect"], "only the untouched rect remains");
  eq(objects[0].x1, 400, "the second rect survived");
  eq(await a.eval("whiteboard.renderer.hidden.size"), 0, "nothing left hidden");
};

scenarios["clear empties the board for everyone"] = async ({ open }) => {
  const [a, b] = await open("clear", 2);
  await a.drag(line(100, 100, 300, 100));
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 1, "stroke on B");
  a.acceptDialogs = false;
  await a.eval("document.getElementById('clear').click()");
  await sleep(300);
  eq(await b.eval("whiteboard.state.objects.size"), 1, "cancelled clear keeps the board");
  a.acceptDialogs = true;
  await a.eval("document.getElementById('clear').click()");
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 0, "cleared on B");
  assert(a.dialogs.every((d) => d.includes("Clear the whole board")), "confirm dialog shown");
  await converge([a, b]);
};

scenarios["zoom to fit frames the content"] = async ({ open }) => {
  const [a] = await open("fit", 1);
  await a.drag(line(100, 100, 200, 150, 5));
  await waitFor(async () => (await a.eval(`${OBJECTS}[0]?.open`)) === false, "stroke finished");
  await a.eval("whiteboard.view.zoomAt(0, 0, 0.3); whiteboard.view.panBy(-500, 300); whiteboard.renderer.invalidate()");
  await a.key("!", { code: "Digit1", modifiers: 8 });
  const view = await a.eval("({...whiteboard.view})");
  assert(view.scale > 1, `zoomed in to fit (${view.scale})`);
  const [cx, cy] = await a.eval("whiteboard.view.toScreen(150, 125)");
  const [w, h] = await a.eval("[whiteboard.renderer.width, whiteboard.renderer.height]");
  // Centered horizontally, and vertically in the area below the toolbar.
  const midY = 72 + (h - 72 - 40) / 2;
  assert(Math.abs(cx - w / 2) < 2 && Math.abs(cy - midY) < 2, `content centered (${cx}, ${cy})`);
};

scenarios["select and move objects"] = async ({ open }) => {
  const [a, b] = await open("move", 2);
  await a.key("r");
  await a.drag(line(100, 100, 200, 200, 5));
  await a.key("o");
  await a.drag(line(400, 100, 500, 200, 5));
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 2, "2 shapes");
  // B moves A's rectangle: anyone can edit any object.
  await b.key("v");
  await b.drag(line(100, 150, 250, 200, 8));
  const { objects } = await converge([a, b]);
  eq([objects[0].x1, objects[0].y1, objects[0].x2, objects[0].y2], [250, 150, 350, 250], "rect moved");
  eq([objects[1].x1, objects[1].y1], [400, 100], "ellipse untouched");
  eq(await b.eval("whiteboard.renderer.hidden.size"), 0, "move preview handed over");
  assert((await a.pixel(250, 200)) > 0, "A renders the rect at its new place");
  assert((await a.pixel(100, 163)) === 0, "and not at the old one");
};

scenarios["marquee select, restyle and delete"] = async ({ open }) => {
  const [a, b] = await open("restyle", 2);
  await a.drag(line(100, 100, 300, 100, 10));
  await a.key("r");
  await a.drag(line(100, 200, 300, 300, 5));
  await a.key("o");
  await a.drag(line(600, 200, 700, 300, 5));
  await waitFor(async () => (await b.eval(`${OBJECTS}.filter(o => !o.open).length`)) === 3, "3 objects");
  await a.key("v");
  await a.drag(line(80, 80, 350, 350, 5)); // marquee around the stroke and the rect
  const [strokeId, rectId] = await a.eval(`${OBJECTS}.map(o => o.op_id)`);
  eq(await a.eval("[...whiteboard.select.selection]"), [strokeId, rectId], "marquee selected 2 objects");
  await a.eval("document.querySelectorAll('#colors button')[1].click()"); // red
  await a.eval("document.querySelectorAll('#widths button')[3].click()"); // widest
  let { objects } = await converge([a, b]);
  eq(objects.map((o) => o.color), ["#e03131", "#e03131", "#1e1e1e"], "selection recolored");
  eq(objects.map((o) => o.width), [16, 16, 4], "selection widened");
  await a.key("Delete");
  ({ objects } = await converge([a, b]));
  eq(objects.map((o) => o.kind), ["ellipse"], "Delete erased the selection");
};

scenarios["double-click edits text"] = async ({ open }) => {
  const [a, b] = await open("edit-text", 2);
  await a.key("t");
  await a.click(200, 200);
  await waitFor(() => a.eval("document.activeElement?.className === 'text-editor'"), "editor");
  await a.type("Draft");
  await a.key("Enter", { modifiers: 2 });
  await waitFor(async () => (await b.eval("whiteboard.state.objects.size")) === 1, "text on B");
  const [text] = await b.eval(OBJECTS);
  // B edits A's text.
  await b.key("v");
  await b.dblclick(text.x + 10, text.y + 10);
  await waitFor(() => b.eval("document.activeElement?.className === 'text-editor'"), "B editor");
  eq(await b.eval("document.activeElement.value"), "Draft", "editor shows the current text");
  await b.eval("document.activeElement.select()");
  await b.type("Final");
  await b.key("Enter", { modifiers: 2 });
  const { objects } = await converge([a, b]);
  eq(objects.map((o) => o.text), ["Final"], "text edited for everyone");
  eq(objects[0].op_id, text.op_id, "same object, edited in place");
};

scenarios["strokes being drawn can't be edited"] = async ({ open }) => {
  const [a, b] = await open("open-stroke", 2);
  // A starts a stroke and keeps the button down.
  await a.front();
  await a.mouse("mousePressed", 100, 300);
  for (const [x, y] of line(100, 300, 400, 300, 10).slice(1)) {
    await a.mouse("mouseMoved", x, y);
    await sleep(16);
  }
  await waitFor(async () => (await b.eval(`${OBJECTS}[0]?.open`)) === true, "open stroke on B");
  const opId = await b.eval(`${OBJECTS}[0].op_id`);
  const ack = await b.eval(`whiteboard.net.request("update", {op_ids: [${opId}], dx: 50})`);
  eq(ack.error, "object_open", "server refuses to move an open stroke");
  await b.key("v");
  await b.click(250, 300);
  eq(await b.eval("whiteboard.select.selection.size"), 0, "open stroke is not selectable");
  await a.front();
  await a.mouse("mouseReleased", 400, 300, { buttons: 0 });
  await waitFor(async () => (await b.eval(`${OBJECTS}[0].open`)) === false, "stroke finished");
  await b.click(250, 300);
  eq(await b.eval("[...whiteboard.select.selection]"), [opId], "selectable once finished");
};

scenarios["presence and cursors"] = async ({ open, browser }) => {
  const [a] = await open("presence", 1);
  // B sets a name before joining.
  const b = await browser.newPage(`${BASE}/`);
  await b.eval("localStorage.setItem('whiteboard.name', 'Bea')");
  await b.goto(`${BASE}/b/presence`);
  await b.ready();
  await waitFor(async () => (await a.eval("whiteboard.users.size")) === 2, "A sees 2 users");
  const users = await a.eval("[...whiteboard.users.values()]");
  const bea = users.find((u) => u.name === "Bea");
  assert(bea, "A knows B's name");
  eq(await a.eval("document.querySelectorAll('#users .avatar').length"), 2, "two avatars on A");
  eq(await b.eval("document.getElementById('name').textContent"), "Bea", "B's name button");
  // B moves the pointer; A sees B's cursor.
  await b.front();
  for (const [x, y] of line(300, 300, 400, 350, 10)) {
    await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await sleep(20);
  }
  await waitFor(async () => (await a.eval(`whiteboard.presence.cursors.get("${bea.author}")?.x`)) === 400, "cursor on A");
  eq(await a.eval(`whiteboard.presence.cursors.get("${bea.author}").y`), 350, "cursor y");
  eq(await b.eval("whiteboard.presence.cursors.size"), 0, "B gets no echo of its own cursor");
  assert((await a.pixel(404, 362, "overlay")) > 0, "A draws B's cursor");
  // The clear dialog counts the others on the board.
  await a.eval("document.getElementById('clear').click()");
  assert(a.dialogs.at(-1).includes("1 other person is here"), `dialog counts users: ${a.dialogs.at(-1)}`);
  // B leaves: A drops B's avatar and cursor.
  await b.send("Page.close").catch(() => {});
  await waitFor(async () => (await a.eval("whiteboard.users.size")) === 1, "B left");
  eq(await a.eval("whiteboard.presence.cursors.size"), 0, "B's cursor removed");
};

scenarios["renaming rejoins with the new name"] = async ({ open }) => {
  const [a, b] = await open("rename", 2);
  a.promptAnswer = "Alex";
  await a.eval("document.getElementById('name').click()");
  await waitFor(async () => (await b.eval("[...whiteboard.users.values()].some(u => u.name === 'Alex')")), "B sees the new name");
  await a.ready();
  eq(await a.eval("document.getElementById('name').textContent"), "Alex", "name button updated");
  eq(await b.eval("whiteboard.users.size"), 2, "still two users");
};

scenarios["PNG and JSON export"] = async ({ open }) => {
  const [a] = await open("export", 1);
  await a.key("r");
  await a.drag(line(200, 200, 400, 300, 5));
  await a.drag(line(500, 400, 700, 450, 10)); // still the rect tool: second rect
  await waitFor(async () => (await a.eval("whiteboard.state.objects.size")) === 2, "2 shapes");
  // Capture downloads instead of saving them.
  await a.eval(`window.__downloads = []; HTMLAnchorElement.prototype.click = function () {
    window.__downloads.push({ href: this.href, name: this.download }); }`);
  const board = await a.eval("whiteboard.exportPng('board')");
  assert(/^board-export-\d{8}-\d{6}\.png$/.test(board.filename), `filename ${board.filename}`);
  // The content box (shapes padded by their stroke) plus a 32-unit margin, at 2× scale.
  const box = await a.eval(`import("/static/js/state.js").then(m => m.contentBox(whiteboard.state.objects))`);
  const expected = [Math.round((box.x1 - box.x0 + 64) * 2), Math.round((box.y1 - box.y0 + 64) * 2)];
  eq([board.width, board.height], expected, "board export size");
  assert(board.size > 1000, "PNG has content");
  const view = await a.eval("whiteboard.exportPng('view')");
  const [w, h] = await a.eval("[whiteboard.renderer.width, whiteboard.renderer.height]");
  const dpr = await a.eval("window.devicePixelRatio");
  eq([view.width, view.height], [Math.round(w * dpr), Math.round(h * dpr)], "view export size");
  // Huge boards are scaled down to the canvas limits.
  const capped = await a.eval(`import("/static/js/export.js").then(m =>
    m.exportSize({x0: 0, y0: 0, x1: 100000, y1: 100000}, 2))`);
  assert(capped.width * capped.height <= 16e6 && capped.width <= 8192, `capped ${JSON.stringify(capped)}`);
  // The menu offers JSON, served by the export route.
  await a.eval("document.getElementById('export').click()");
  eq(await a.eval("document.getElementById('export-menu').hidden"), false, "menu open");
  await a.eval("document.querySelector('[data-export=json]').click()");
  const dl = await a.eval("window.__downloads.at(-1).href");
  assert(dl.endsWith("/b/export/export.json"), `json link ${dl}`);
  const json = await a.eval(`fetch("/b/export/export.json").then(r => r.json())`);
  eq(json.objects.map((o) => o.kind), ["rect", "rect"], "JSON export has the objects");
  eq(await a.eval("document.getElementById('export-menu').hidden"), true, "menu closed");
};

// ---------------------------------------------------------------- M6: diagram shapes and labels

/** Pixels in a square around (x, y) on a page's base canvas that aren't transparent. */
async function inkAround(page, x, y, r = 12) {
  await page.settle();
  return page.eval(`(() => {
    const d = document.getElementById("base").getContext("2d")
      .getImageData(${x - r}, ${y - r}, ${2 * r}, ${2 * r}).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
    return n;
  })()`);
}

const SHAPES_JS = 'import("/static/js/shapes.js")';
const LONG_LABEL =
  "Message broker for every kitchen sensor, the dashboards, the logger and the alarm panels in the hallway and the garage";
const isLabelEditor = "document.activeElement?.classList.contains('label-editor') === true";

/** Wait until a page holds `n` objects (a drawn shape arrives through the stream). */
function objectCount(page, n) {
  return waitFor(async () => (await page.eval("whiteboard.state.objects.size")) === n, `${n} objects`);
}

function editorClosed(page) {
  return waitFor(() => page.eval("!document.querySelector('.text-editor')"), "editor closed");
}

async function pickShape(page, kind) {
  await page.eval(`document.getElementById("shape-button").click()`);
  eq(await page.eval(`document.getElementById("shape-menu").hidden`), false, "shape menu open");
  await page.eval(`document.querySelector('[data-kind="${kind}"]').click()`);
  eq(await page.eval(`document.getElementById("shape-menu").hidden`), true, "shape menu closed");
}

scenarios["diagram shapes and labels"] = async ({ open }) => {
  const [a, b] = await open("shape-labels", 2);
  await pickShape(a, "cylinder");
  eq(await a.eval("whiteboard.tools.name"), "cylinder", "flyout picked the cylinder tool");
  eq(await a.eval(`document.getElementById("shape-button").dataset.tool`), "cylinder", "button shows it");
  await a.drag(line(100, 100, 300, 200, 5));
  await objectCount(a, 1);
  // Double-click with the select tool to label it; a long label makes it grow taller.
  await a.key("v");
  await a.dblclick(200, 150);
  await waitFor(() => a.eval(isLabelEditor), "label editor");
  await a.type(LONG_LABEL);
  await a.key("Escape"); // Escape saves a label
  let { objects } = await converge([a, b]);
  const [cyl] = objects;
  eq(cyl.label, LONG_LABEL, "label saved");
  eq([cyl.x1, cyl.y1, cyl.x2], [100, 100, 300], "grows downward only");
  const need = await a.eval(`${SHAPES_JS}.then(m => m.minHeightForLabel(
    [...whiteboard.state.objects.values()][0]))`);
  assert(cyl.y2 - cyl.y1 >= need && cyl.y2 > 200, `grew to fit: height ${cyl.y2 - cyl.y1}, need ${need}`);
  assert((await inkAround(b, 200, (cyl.y1 + cyl.y2) / 2 + 10)) > 20, "label drawn on B");

  // The text tool edits the label of a box shape it clicks inside.
  await a.key("r");
  await a.drag(line(400, 100, 600, 200, 5));
  await objectCount(a, 2);
  await a.key("t");
  await a.click(500, 150);
  await waitFor(() => a.eval(isLabelEditor), "label editor from the text tool");
  await a.type("Sensor");
  await a.key("Enter", { modifiers: 2 });
  await editorClosed(a);
  // Label an arrow by double-clicking it.
  await a.key("a");
  await a.drag(line(100, 450, 400, 450, 5));
  await objectCount(a, 3);
  await a.key("v");
  await a.dblclick(250, 450);
  await waitFor(() => a.eval(isLabelEditor), "arrow label editor");
  await a.type("sensors/+/temp");
  await a.click(700, 550); // clicking elsewhere saves
  ({ objects } = await converge([a, b]));
  eq(objects.map((o) => [o.kind, o.label]), [
    ["cylinder", cyl.label],
    ["rect", "Sensor"],
    ["arrow", "sensors/+/temp"],
  ], "labels on every shape, no text objects");
  assert((await inkAround(b, 500, 150)) > 10, "rect label drawn on B");
  // The PNG export has the label pixels too.
  const dark = await a.eval(`import("/static/js/export.js").then(m => {
    const { canvas } = m.renderToCanvas(whiteboard.state.objects, {x0: 450, y0: 130, x1: 550, y1: 170}, 1);
    const d = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 128) n++;
    return n;
  })`);
  assert(dark > 20, `label in PNG export (${dark} dark pixels)`);
};

scenarios["resize, kind change and label limits"] = async ({ open }) => {
  const [a, b] = await open("shape-resize", 2);
  await a.key("r");
  await a.drag(line(100, 100, 300, 200, 5));
  await objectCount(a, 1);
  await a.key("v");
  await a.click(100, 150); // on the outline
  eq(await a.eval("whiteboard.select.selection.size"), 1, "rect selected");
  // Drag the bottom-right handle.
  await a.drag(line(300, 200, 400, 260, 6));
  let { objects } = await converge([a, b]);
  eq([objects[0].x1, objects[0].y1, objects[0].x2, objects[0].y2], [100, 100, 400, 260], "resized on B");
  // Enter edits the selected shape's label.
  await a.click(100, 150);
  await a.key("Enter");
  await waitFor(() => a.eval(isLabelEditor), "label editor from Enter");
  await a.type("A label that is long enough to need several lines in a narrow box");
  await a.key("Escape");
  await editorClosed(a);
  await converge([a, b]);
  // Shrinking stops at the height the label needs.
  await a.click(250, 150);
  await a.drag(line(400, 260, 200, 110, 6));
  ({ objects } = await converge([a, b]));
  const need = await a.eval(`${SHAPES_JS}.then(m => m.minHeightForLabel(
    [...whiteboard.state.objects.values()][0]))`);
  const r = objects[0];
  eq([r.x1, r.y1, r.x2], [100, 100, 200], "width follows the handle");
  assert(Math.abs(r.y2 - r.y1 - need) < 0.02, `height clamped to the label: ${r.y2 - r.y1} vs ${need}`);
  // Change kind through the flyout while selected: it grows again to fit the diamond's text box.
  await a.click(150, 150);
  await pickShape(a, "diamond");
  eq(await a.eval("whiteboard.tools.name"), "select", "still selecting");
  ({ objects } = await converge([a, b]));
  eq(objects[0].kind, "diamond", "kind changed on B");
  const needDiamond = await a.eval(`${SHAPES_JS}.then(m => m.minHeightForLabel(
    [...whiteboard.state.objects.values()][0]))`);
  assert(objects[0].y2 - objects[0].y1 >= needDiamond - 0.01, "diamond grew to fit its label");
  // A box can't become an arrow.
  await pickShape(a, "arrow");
  await waitFor(() => a.eval("document.getElementById('toasts').textContent.includes('Only')"), "toast");
  ({ objects } = await converge([a, b]));
  eq(objects[0].kind, "diamond", "box didn't become an arrow");
  // Line endpoints have handles.
  await a.key("l");
  await a.drag(line(500, 400, 700, 400, 5));
  await objectCount(a, 2);
  await a.key("v");
  await a.click(600, 400);
  await a.drag(line(700, 400, 700, 500, 6));
  ({ objects } = await converge([a, b]));
  const ln = objects[1];
  eq([ln.x1, ln.y1, ln.x2, ln.y2], [500, 400, 700, 500], "line end moved on B");
};

// ---------------------------------------------------------------- M7: MQTT message cards

const EDITOR = ".mqtt-editor";

async function fill(page, name, text) {
  await page.eval(`(() => { const el = document.querySelector('${EDITOR} [name=${name}]');
    el.focus(); el.select(); })()`);
  await page.type(text);
}

const editorOpen = (page) => waitFor(() => page.eval(`!!document.querySelector('${EDITOR}')`), "MQTT editor");
const editorGone = (page) => waitFor(() => page.eval(`!document.querySelector('${EDITOR}')`), "MQTT editor closed");
const editorText = (page, sel) => page.eval(`document.querySelector('${EDITOR} ${sel}').textContent`);

async function newCard(page, x, y, { topic, sender, receiver, qos, payload }) {
  await page.key("m");
  await page.click(x, y);
  await editorOpen(page);
  await fill(page, "topic", topic);
  await fill(page, "sender", sender);
  await fill(page, "receiver", receiver);
  if (qos !== undefined) await page.eval(`document.querySelector('${EDITOR} [data-qos="${qos}"]').click()`);
  if (payload) await fill(page, "payload", payload);
  await page.key("Enter", { modifiers: 2 });
  await editorGone(page);
}

const cards = (page) => page.eval(`${OBJECTS}.filter(o => o.type === "mqtt")`);

scenarios["MQTT cards: create, typed payload and format"] = async ({ open }) => {
  const [a, b] = await open("mqtt-create", 2);
  await a.key("m");
  await a.click(150, 120);
  await editorOpen(a);
  eq(await a.eval(`document.querySelector('${EDITOR} .mqtt-save').disabled`), true, "Save disabled while empty");
  await fill(a, "topic", "sensors/t+");
  assert((await editorText(a, '[data-for="topic"]')).includes("level 2"), "topic error names the level");
  await fill(a, "topic", "sensors/kitchen/temp");
  eq(await editorText(a, '[data-for="topic"]'), "", "valid topic");
  await fill(a, "sender", "Sensor A");
  await fill(a, "receiver", "Broker, Dashboard");
  await fill(a, "rate", "every 10 s");
  await a.eval(`document.querySelector('${EDITOR} [data-qos="1"]').click()`);
  await a.eval(`document.querySelector('${EDITOR} [name=retain]').click()`);
  await fill(a, "payload", '{"temp":"int16","unit":"C","rssi?":int8,\n"state": "on"|"off"}');
  eq(await editorText(a, ".mqtt-payload-status"), "typed (4 fields)", "live payload status");
  await a.eval(`document.querySelector('${EDITOR} .mqtt-format').click()`);
  const formatted = '{\n  "temp": int16,\n  "unit": "C",\n  "rssi?": int8,\n  "state": "on" | "off"\n}';
  eq(await a.eval(`document.querySelector('${EDITOR} [name=payload]').value`), formatted, "Format");
  await fill(a, "notes", "Retained so dashboards get the last value.");
  await a.key("Enter", { modifiers: 2 });
  await editorGone(a);
  await waitFor(async () => (await cards(b)).length === 1, "card on B");
  const { objects } = await converge([a, b]);
  const card = objects[0];
  eq(
    [card.topic, card.qos, card.retain, card.sender, card.receiver, card.rate, card.payload, card.x, card.y, card.w],
    ["sensors/kitchen/temp", 1, true, "Sensor A", "Broker, Dashboard", "every 10 s", formatted, 150, 120, 320],
    "card fields on B",
  );
  assert((await inkAround(b, 250, 132, 10)) > 40, "header band drawn on B");
  // An invalid payload shows where the problem is, and Escape discards the edit.
  await a.key("v");
  await a.dblclick(250, 160);
  await editorOpen(a);
  eq(await a.eval(`document.querySelector('${EDITOR} [name=topic]').value`), "sensors/kitchen/temp", "editor shows the card");
  await fill(a, "payload", '{\n  "t": int16\n  "u": char\n}');
  eq(await editorText(a, ".mqtt-payload-status"), 'invalid: expected "," or "}" at 3:3', "error position");
  eq(await a.eval(`document.querySelector('${EDITOR} .mqtt-gutter .error')?.textContent`), "3", "gutter marks line 3");
  await a.key("Escape");
  await editorGone(a);
  eq((await cards(a))[0].payload, formatted, "Escape discarded the edit");
};

scenarios["MQTT cards: suggestions, conflicts and concurrent edits"] = async ({ open }) => {
  const [a, b] = await open("mqtt-conflicts", 2);
  await newCard(a, 100, 100, { topic: "home/temp", sender: "Sensor A", receiver: "Broker", qos: 1, payload: '{"t": int16}' });
  await waitFor(async () => (await cards(b)).length === 1, "first card on B");
  // B's editor suggests the devices and topics already on the board.
  await b.key("m");
  await b.click(600, 100);
  await editorOpen(b);
  eq(await b.eval(`[...document.querySelectorAll('#mqtt-devices option')].map(o => o.value)`), ["Broker", "Sensor A"], "device suggestions");
  eq(await b.eval(`[...document.querySelectorAll('#mqtt-topics option')].map(o => o.value)`), ["home/temp"], "topic suggestions");
  await fill(b, "topic", "home/temp");
  await fill(b, "sender", "Sensor B");
  await fill(b, "receiver", "Broker");
  await fill(b, "payload", '{ "t" : "int16" }'); // same payload, written differently
  await b.key("Enter", { modifiers: 2 });
  await editorGone(b);
  // QoS 0 vs 1 on the same topic: both cards are in conflict, on both pages.
  const conflicts = (page) =>
    page.eval(`import("/static/js/render.js").then(m => [...m.cardConflicts(whiteboard.state.objects).entries()]
      .map(([id, list]) => [id, list.map(c => c.diffs.join())]))`);
  await waitFor(async () => (await conflicts(a)).length === 2, "conflict on A");
  eq(await conflicts(b), await conflicts(a), "same conflicts on B");
  eq((await conflicts(a))[0][1], ["QoS 1 vs 0"], "only QoS differs (payloads are the same)");
  const [first, second] = await cards(a);
  // A opens the first card: the editor lists the conflict.
  await a.key("v");
  await a.dblclick(200, 140);
  await editorOpen(a);
  assert((await editorText(a, ".mqtt-conflicts")).includes("Sensor B: QoS 1 vs 0"), "editor lists the conflict");
  const viewAt = () => a.eval("[whiteboard.view.x, whiteboard.view.y]");
  const before = await viewAt();
  await a.eval(`document.querySelector('${EDITOR} .mqtt-conflict').click()`);
  assert((await viewAt())[0] < before[0], "clicking the conflict pans to the other card");
  await a.eval(`whiteboard.view.x = ${before[0]}; whiteboard.view.y = ${before[1]}; whiteboard.renderer.invalidate()`);
  // B changes the QoS of that card while A's editor is open: A's untouched QoS follows.
  await b.eval(`whiteboard.net.request("update", {op_ids: [${first.op_id}], qos: 0})`);
  await waitFor(() => a.eval(`document.querySelector('${EDITOR} [data-qos="0"]').getAttribute("aria-checked") === "true"`), "remote QoS shown");
  // A edits the payload: saving sends only that field, so B's QoS change survives.
  await fill(a, "payload", '{"t": int32}');
  await a.key("Enter", { modifiers: 2 });
  await editorGone(a);
  let { objects } = await converge([a, b]);
  eq([objects[0].qos, objects[0].payload], [0, '{"t": int32}'], "both edits survive");
  // Ctrl+D duplicates the selected card 16 units down and right.
  await a.click(200, 140);
  await a.key("d", { modifiers: 2 });
  await waitFor(async () => (await cards(b)).length === 3, "duplicate on B");
  ({ objects } = await converge([a, b]));
  const copy = objects[2];
  eq([copy.x, copy.y, copy.topic, copy.payload], [116, 116, "home/temp", '{"t": int32}'], "copy");
  eq(await a.eval("[...whiteboard.select.selection]"), [copy.op_id], "the copy is selected");
  // Resize the copy's width with its east handle.
  const mid = await a.eval(`import("/static/js/mqtt-card.js").then(m =>
    ${copy.y} + m.cardHeight([...whiteboard.state.objects.values()].at(-1)) / 2)`);
  await a.drag(line(copy.x + copy.w, mid, copy.x + copy.w + 100, mid, 5));
  ({ objects } = await converge([a, b]));
  eq([objects[2].x, objects[2].w], [116, 420], "card width resized");
  // The Markdown export has the table and the conflicts.
  await a.eval(`window.__downloads = []; HTMLAnchorElement.prototype.click = function () {
    window.__downloads.push({ href: this.href, name: this.download }); }`);
  const md = await a.eval(`import("/static/js/export.js").then(m => m.exportMarkdown(whiteboard))`);
  eq(md.filename, "mqtt-conflicts-mqtt.md", "Markdown filename");
  assert(md.text.includes("| `home/temp` | 0 | no | Sensor B | Broker |  |"), "table row");
  assert(md.text.includes("## Conflicts"), `conflicts section:\n${md.text}`);
  eq(second.sender, "Sensor B", "second card");
};

// ---------------------------------------------------------------- M9: undo and redo

const CTRL = 2;
const SHIFT = 8;
const undo = (page) => page.key("z", { modifiers: CTRL });
const redo = (page) => page.key("z", { modifiers: CTRL | SHIFT });
const ids = (objects) => objects.map((o) => o.op_id);

scenarios["undo and redo: draw, erase and move"] = async ({ open }) => {
  const [a, b] = await open("undo", 2);
  eq(await a.eval("document.getElementById('undo').disabled"), true, "nothing to undo yet");
  await a.drag(line(100, 100, 500, 100));
  await a.key("r");
  await a.drag(line(100, 200, 300, 300, 5));
  let { objects } = await converge([a, b]);
  const [strokeId, rectId] = ids(objects);
  eq(await a.eval("document.getElementById('undo').disabled"), false, "undo button enabled");

  // Undo the rect, then the stroke; redo both: same ids, same z-order.
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq(ids(objects), [strokeId], "rect undone for everyone");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq(ids(objects), [], "stroke undone");
  eq(await a.eval("document.getElementById('redo').disabled"), false, "redo button enabled");
  await a.eval("document.getElementById('redo').click()");
  await converge([a, b]);
  await redo(a);
  ({ objects } = await converge([a, b]));
  eq(ids(objects), [strokeId, rectId], "redo restores the same ids in order");
  eq(objects[0].points.length > 10, true, "the stroke came back whole");

  // Erase the stroke with one drag, undo: it returns below the rect.
  await a.key("e");
  await a.drag(line(250, 60, 260, 140, 6));
  ({ objects } = await converge([a, b]));
  eq(ids(objects), [rectId], "stroke erased");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq(ids(objects), [strokeId, rectId], "erase undone, z-order kept");
  assert((await b.pixel(400, 100)) > 0, "B draws the restored stroke");

  // Move the rect, undo the move; Ctrl+Y redoes it.
  await a.key("v");
  await a.drag(line(100, 250, 200, 300, 8));
  ({ objects } = await converge([a, b]));
  eq([objects[1].x1, objects[1].y1], [200, 250], "rect moved");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq([objects[1].x1, objects[1].y1], [100, 200], "move undone");
  await a.key("y", { modifiers: CTRL });
  ({ objects } = await converge([a, b]));
  eq([objects[1].x1, objects[1].y1], [200, 250], "Ctrl+Y redoes");

  // B's history is its own: B has nothing to undo.
  eq(await b.eval("whiteboard.history.canUndo"), false, "per-tab history");
};

scenarios["undo leaves other people's changes alone"] = async ({ open }) => {
  const [a, b] = await open("undo-others", 2);
  await a.key("r");
  await a.drag(line(100, 100, 300, 200, 5));
  let { objects } = await converge([a, b]);
  const [rectId] = ids(objects);

  // A recolors and moves the rect; B then recolors it and moves it as well.
  await a.key("v");
  await a.click(150, 100); // on the top edge, away from the resize handles
  await a.eval("document.querySelectorAll('#colors button')[1].click()"); // red
  await converge([a, b]);
  await a.drag(line(150, 100, 200, 100, 5));
  await converge([a, b]);
  await b.eval(`whiteboard.net.request("update", {op_ids: [${rectId}], color: "#1971c2", dx: 0, dy: 100})`);
  ({ objects } = await converge([a, b]));
  eq([objects[0].x1, objects[0].y1, objects[0].color], [150, 200, "#1971c2"], "B's edits applied");

  // Undo A's move: relative, so B's move stays. Undo A's recolor: skipped, B's color stays.
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq([objects[0].x1, objects[0].y1], [100, 200], "A's move undone, B's kept");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq(objects[0].color, "#1971c2", "B's color kept");
  eq(ids(objects), [rectId], "a fully skipped step doesn't fall through to the create");
  assert(/changed by someone else/.test(await a.eval("document.getElementById('toasts').textContent")), "toast says why");

  // Ctrl+Z inside the text editor is the browser's own undo, not the board's.
  await a.key("t");
  await a.click(500, 400);
  await waitFor(() => a.eval("document.activeElement?.classList.contains('text-editor') === true"), "text editor");
  await a.type("hi");
  const before = await a.eval("whiteboard.history.undoStack.length");
  await undo(a);
  eq(await a.eval("whiteboard.history.undoStack.length"), before, "editor keeps Ctrl+Z");
  await a.key("Escape");

  // A clear by anyone wipes every history.
  await a.key("r");
  await a.drag(line(400, 100, 500, 200, 5));
  await converge([a, b]);
  eq(await a.eval("whiteboard.history.canUndo"), true, "something to undo");
  await b.eval(`whiteboard.net.request("clear", {})`);
  await converge([a, b]);
  eq(await a.eval("whiteboard.history.canUndo || whiteboard.history.canRedo"), false, "clear wiped the history");
  eq(await a.eval("document.getElementById('undo').disabled"), true, "undo button disabled");
};

scenarios["undo and redo: labels, duplicates and MQTT cards"] = async ({ open }) => {
  const [a, b] = await open("undo-edits", 2);
  await a.key("r");
  await a.drag(line(100, 100, 300, 200, 5));
  await converge([a, b]);
  // A long label grows the rect; one undo takes back both the label and the growth.
  await a.key("v");
  await a.dblclick(200, 150);
  await waitFor(() => a.eval(isLabelEditor), "label editor");
  await a.type(LONG_LABEL);
  await a.key("Escape");
  let { objects } = await converge([a, b]);
  assert(objects[0].y2 > 200, "label grew the rect");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq([objects[0].label, objects[0].y2], ["", 200], "label and growth undone together");
  await redo(a);
  ({ objects } = await converge([a, b]));
  eq(objects[0].label, LONG_LABEL, "label redone");

  // Ctrl+D duplicates; one undo removes the copy.
  await a.click(150, 100);
  await a.key("d", { modifiers: CTRL });
  ({ objects } = await converge([a, b]));
  eq(objects.length, 2, "duplicated");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq(objects.length, 1, "duplicate undone");

  // An MQTT card: create, edit the topic in the editor, undo the edit, undo the card, redo it.
  await a.key("m");
  await a.click(500, 300);
  await editorOpen(a);
  await fill(a, "topic", "home/temp");
  await fill(a, "sender", "Sensor");
  await fill(a, "receiver", "Broker");
  await a.key("Enter", { modifiers: CTRL });
  await editorGone(a);
  await converge([a, b]);
  await a.key("v");
  await a.dblclick(600, 340);
  await editorOpen(a);
  await fill(a, "topic", "home/kitchen/temp");
  await a.key("Enter", { modifiers: CTRL });
  await editorGone(a);
  ({ objects } = await converge([a, b]));
  const cardId = objects[1].op_id;
  eq(objects[1].topic, "home/kitchen/temp", "topic edited");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq(objects[1].topic, "home/temp", "topic edit undone");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq(objects.length, 1, "card creation undone");
  await redo(a);
  ({ objects } = await converge([a, b]));
  eq([objects[1].op_id, objects[1].topic], [cardId, "home/temp"], "card back with its id");
};

// ---------------------------------------------------------------- M10: attached lines

scenarios["attached lines follow their shapes"] = async ({ open }) => {
  const [a, b] = await open("attached", 2);
  await a.key("r");
  await a.drag(line(100, 100, 200, 200, 5));
  await a.drag(line(400, 100, 500, 200, 5));
  await a.key("a");
  await a.drag(line(150, 150, 450, 150, 8)); // from inside one box into the other
  let { objects } = await converge([a, b]);
  const [box1, box2, arrow] = objects;
  eq([arrow.start, arrow.end], [{ op_id: box1.op_id }, { op_id: box2.op_id }], "both ends attached");
  eq([arrow.x1, arrow.y1, arrow.x2, arrow.y2], [200, 150, 400, 150], "ends on the boxes");

  // Moving a box moves the arrow for everyone, in the same op.
  await a.key("v");
  await a.drag(line(420, 100, 420, 300, 8)); // grab box 2 by its top edge
  ({ objects } = await converge([a, b]));
  const moved = objects[2];
  eq([moved.x1, moved.x2], [200, 400], "the arrow still runs between the boxes");
  assert(moved.y2 > 150, "its end followed box 2 down");
  assert((await b.pixel(300, Math.round((moved.y1 + moved.y2) / 2))) > 0, "B draws the arrow at its new place");

  // A pinned end: start on box 1's bottom dot.
  await a.key("l");
  await a.drag(line(150, 200, 150, 400, 8));
  ({ objects } = await converge([a, b]));
  eq(objects[3].start, { op_id: box1.op_id, fx: 0.5, fy: 1 }, "pinned to the side midpoint");
  eq(objects[3].end, null, "the other end is free");

  // Dragging the arrow on its own detaches it; undo attaches it again.
  await a.key("v");
  await a.click(10, 10); // clear the selection
  const mid = [(moved.x1 + moved.x2) / 2, (moved.y1 + moved.y2) / 2];
  await a.drag(line(mid[0], mid[1], mid[0], mid[1] + 300, 8));
  ({ objects } = await converge([a, b]));
  eq([objects[2].start, objects[2].end], [null, null], "moved alone: detached");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq([objects[2].start, objects[2].end], [{ op_id: box1.op_id }, { op_id: box2.op_id }], "undo re-attached it");
  eq([objects[2].x1, objects[2].x2], [200, 400], "and put it back between the boxes");

  // Erasing a box leaves the arrow; undoing the erase brings both back attached.
  await a.eval(`whiteboard.select.select([${box2.op_id}])`);
  await a.key("Delete");
  ({ objects } = await converge([a, b]));
  eq(objects.map((o) => o.op_id).includes(arrow.op_id), true, "the arrow stays");
  await undo(a);
  ({ objects } = await converge([a, b]));
  eq(objects[2].end, { op_id: box2.op_id }, "still attached after the box came back");
};

// ---------------------------------------------------------------- M8: AsyncAPI

const ASYNCAPI_UI = `import("/static/js/asyncapi-ui.js")`;
const mqttCards = (page) =>
  page.eval(`${OBJECTS}.filter(o => o.type === "mqtt").map(({op_id, author, type, ...c}) => c)`);

scenarios["AsyncAPI: export, version setting and import round trip"] = async ({ open }) => {
  const [a, b] = await open("asyncapi-src", 2);
  const cards = [
    { x: 40, y: 80, topic: "sensors/kitchen/temp", qos: 1, retain: true, sender: "Sensor A", receiver: "Broker, Dashboard",
      rate: "every 10 s", payload: '{\n  "t": int16,\n  "unit": "C",\n  "rssi?": int8\n}', notes: "Retained.", color: "#1971c2" },
    { x: 420, y: 80, w: 400, topic: "home/+/light/set", qos: 2, sender: "App", receiver: "Lights", payload: "ON", color: "#9c36b5" },
    { x: 420, y: 360, topic: "home/relay", sender: "Relay", receiver: "Logger", payload: '{\n  "on": true\n}', color: "#2f9e44" },
  ];
  for (const c of cards) await a.eval(`whiteboard.net.request("mqtt", ${JSON.stringify(c)})`);
  await waitFor(async () => (await mqttCards(b)).length === 3, "cards on B");
  // The export dialog: choose one device, set the version (a board setting everyone sees).
  await a.eval(`window.__downloads = []; HTMLAnchorElement.prototype.click = function () {
    window.__downloads.push({ href: this.href, name: this.download }); }`);
  // The menu item is hidden until the export has been validated (ASYNCAPI_EXPORT_ENABLED), so open the
  // dialog directly; import stays in the menu.
  await a.eval("document.getElementById('export').click()");
  const flag = await a.eval(`${ASYNCAPI_UI}.then(m => m.ASYNCAPI_EXPORT_ENABLED)`);
  eq(await a.eval("document.querySelector('[data-export=asyncapi]').hidden"), !flag, "export item hidden while disabled");
  eq(await a.eval("document.querySelector('[data-export=asyncapi-import]').hidden"), false, "import item shown");
  await a.eval("document.getElementById('export').click()");
  await a.eval(`${ASYNCAPI_UI}.then(m => m.openExportDialog(whiteboard))`);
  await waitFor(() => a.eval("!!document.querySelector('.asyncapi-export')"), "export dialog");
  eq(
    await a.eval("[...document.querySelectorAll('.asyncapi-export select option')].map(o => o.value)"),
    ["", "App", "Broker", "Dashboard", "Lights", "Logger", "Relay", "Sensor A"],
    "scope choices",
  );
  await a.eval(`(() => { const s = document.querySelector('.asyncapi-export select'); s.value = "Sensor A"; })()`);
  await a.eval(`(() => { const i = document.querySelector('.asyncapi-export input[name=version]'); i.focus(); i.select(); })()`);
  await a.type("2.3.0");
  await a.eval("[...document.querySelectorAll('.asyncapi-export button')].at(-1).click()");
  await waitFor(() => a.eval("window.__downloads.length === 1"), "AsyncAPI download");
  const dl = await a.eval("window.__downloads[0]");
  eq(dl.name, "asyncapi-src-Sensor_A-asyncapi.yaml", "per-device filename");
  const deviceYaml = await a.eval(`fetch(${JSON.stringify(dl.href)}).then(r => r.text())`);
  assert(deviceYaml.includes("version: 2.3.0") && deviceYaml.includes("Sensor_A_send_sensors_kitchen_temp"), deviceYaml);
  assert(!deviceYaml.includes("home/relay"), "the device's document leaves out other devices' messages");
  await waitFor(() => b.eval("whiteboard.state.settings.asyncapi_version === '2.3.0'"), "version setting on B");
  // The whole board, imported onto an empty board, gives the same cards back.
  const { text } = await a.eval(`${ASYNCAPI_UI}.then(m => m.asyncApiYaml(whiteboard))`);
  const [c] = await open("asyncapi-dst", 1);
  const report = await c.eval(`${ASYNCAPI_UI}.then(m => m.importText(whiteboard, ${JSON.stringify(text)}))`);
  eq([report.created, report.skipped, report.error, report.warnings], [3, 0, null, []], "import report");
  const sortTopic = (list) => list.sort((x, y) => x.topic.localeCompare(y.topic));
  const expected = sortTopic(await mqttCards(a));
  await waitFor(async () => (await mqttCards(c)).length === 3, "imported cards");
  eq(sortTopic(await mqttCards(c)), expected, "cards field by field");
  // Importing again skips them all.
  const again = await c.eval(`${ASYNCAPI_UI}.then(m => m.importText(whiteboard, ${JSON.stringify(text)}))`);
  eq([again.created, again.skipped], [0, 3], "second import skips duplicates");
  await c.eval("document.querySelector('.asyncapi-report button').click()");
};

scenarios["AsyncAPI: import a hand-written file"] = async ({ open }) => {
  const [a] = await open("asyncapi-fixture", 1);
  const fixture = readFileSync(new URL("../tests/js/fixtures/thermostat.asyncapi.yaml", import.meta.url), "utf8");
  const report = await a.eval(`${ASYNCAPI_UI}.then(m => m.importText(whiteboard, ${JSON.stringify(fixture)}))`);
  eq([report.created, report.skipped, report.warnings.length, report.error], [3, 0, 1, null], "fixture report");
  const dialog = await a.eval("document.querySelector('.asyncapi-report').textContent");
  assert(dialog.includes("3 cards created") && dialog.includes("date-time"), dialog);
  const cards = await mqttCards(a);
  eq(cards.map((x) => [x.topic, x.sender, x.receiver]).sort(), [
    ["home/#", "Thermostat", "Logger"],
    ["home/+/temperature", "Room sensor", "Thermostat"],
    ["home/thermostat/setpoint", "Dial", "Thermostat"],
  ], "cards from the fixture");
  // Cards without a saved layout are placed in one column per sender, inside the view.
  const xs = new Set(cards.map((x) => x.x));
  eq(xs.size, 3, "three senders, three columns");
  // Not AsyncAPI 3: the report says why, and nothing is created.
  const bad = await a.eval(`${ASYNCAPI_UI}.then(m => m.importText(whiteboard, "asyncapi: 2.6.0\\ninfo: {}"))`);
  assert(/asyncapi convert/.test(bad.error), bad.error);
  eq((await mqttCards(a)).length, 3, "nothing more created");
};

// ---------------------------------------------------------------- runner

async function main() {
  let server = startServer();
  await waitForHttp(`${BASE}/healthz`);
  const browser = await Browser.launch();
  const pages = [];
  const ctx = {
    browser,
    base: BASE,
    async open(board, n) {
      const opened = [];
      for (let i = 0; i < n; i++) {
        const page = await browser.newPage(`${BASE}/b/${board}`);
        await page.ready();
        opened.push(page);
        pages.push(page);
      }
      return opened;
    },
    async restartServer() {
      await stopServer(server);
      server = startServer();
      await waitForHttp(`${BASE}/healthz`);
    },
  };

  let failed = 0;
  for (const [name, fn] of Object.entries(scenarios)) {
    if (args.only && !name.includes(args.only)) continue;
    const start = Date.now();
    try {
      await fn(ctx);
      const errors = pages.flatMap((p) => p.errors);
      if (errors.length) throw new Error(`page errors:\n  ${errors.join("\n  ")}`);
      console.log(`ok   ${name} (${Date.now() - start} ms)`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}\n     ${e.stack || e}`);
    }
    for (const page of pages.splice(0)) page.errors = [];
  }
  await stopServer(server);
  console.log(failed ? `${failed} scenario(s) failed` : "all scenarios passed");
  return failed ? 1 : 0;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  console.error(e);
} finally {
  for (const child of children) child.kill("SIGKILL");
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
