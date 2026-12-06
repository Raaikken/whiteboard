// Undo and redo (docs/design/16-undo-redo.md). Run with `just test-js` (node --test).

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { History, MAX_IDS, captureProps, plan, propChanges } from "../../src/whiteboard/static/js/history.js";

const board = (...objs) => new Map(objs.map((o) => [o.op_id, { ...o }]));
const shape = (op_id, extra = {}) => ({ op_id, type: "shape", kind: "rect", x1: 0, y1: 0, x2: 10, y2: 10, color: "#000000", ...extra });

describe("plan", () => {
  test("create: undo erases what is still there, redo restores what is gone", () => {
    const objects = board(shape(1), shape(3));
    const entry = { type: "create", ids: [1, 2, 3] };
    assert.deepEqual(plan(entry, objects, "undo"), { ops: [["erase", { op_ids: [1, 3] }]], skipped: 0, missing: 1 });
    assert.deepEqual(plan(entry, board(shape(1)), "redo").ops, [["restore", { op_ids: [2, 3] }]]);
  });

  test("erase: undo restores, redo erases", () => {
    const entry = { type: "erase", ids: [5] };
    assert.deepEqual(plan(entry, board(), "undo").ops, [["restore", { op_ids: [5] }]]);
    assert.deepEqual(plan(entry, board(shape(5)), "redo").ops, [["erase", { op_ids: [5] }]]);
    // Already back (someone else restored it): nothing to do.
    assert.deepEqual(plan(entry, board(shape(5)), "undo").ops, []);
  });

  test("move: the inverse delta, only for objects that exist", () => {
    const entry = { type: "move", ids: [1, 2], dx: 5, dy: -3 };
    assert.deepEqual(plan(entry, board(shape(1)), "undo"), {
      ops: [["update", { op_ids: [1], dx: -5, dy: 3 }]],
      skipped: 0,
      missing: 1,
    });
    assert.deepEqual(plan(entry, board(shape(1), shape(2)), "redo").ops, [["update", { op_ids: [1, 2], dx: 5, dy: -3 }]]);
  });

  test("large selections are split into chunks of MAX_IDS", () => {
    const ids = Array.from({ length: MAX_IDS + 1 }, (_, i) => i + 1);
    const { ops } = plan({ type: "create", ids }, new Map(ids.map((id) => [id, shape(id)])), "undo");
    assert.deepEqual(ops.map(([, p]) => p.op_ids.length), [MAX_IDS, 1]);
  });

  test("props: identical previous values share one update", () => {
    const entry = {
      type: "props",
      changes: [
        { id: 1, before: { color: "#000000" }, after: { color: "#ff0000" } },
        { id: 2, before: { color: "#000000" }, after: { color: "#ff0000" } },
        { id: 3, before: { color: "#00ff00" }, after: { color: "#ff0000" } },
      ],
    };
    const objects = board(shape(1, { color: "#ff0000" }), shape(2, { color: "#ff0000" }), shape(3, { color: "#ff0000" }));
    assert.deepEqual(plan(entry, objects, "undo").ops, [
      ["update", { op_ids: [1, 2], color: "#000000" }],
      ["update", { op_ids: [3], color: "#00ff00" }],
    ]);
  });

  test("props: a property someone else changed since is left alone", () => {
    const entry = { type: "props", changes: [{ id: 1, before: { color: "#000000", width: 2 }, after: { color: "#ff0000", width: 4 } }] };
    const objects = board(shape(1, { color: "#1971c2", width: 4 }));
    assert.deepEqual(plan(entry, objects, "undo"), { ops: [["update", { op_ids: [1], width: 2 }]], skipped: 1, missing: 0 });
    // Redo applies the same rule the other way round.
    const back = board(shape(1, { color: "#1971c2", width: 2 }));
    assert.deepEqual(plan(entry, back, "redo"), { ops: [["update", { op_ids: [1], width: 4 }]], skipped: 1, missing: 0 });
  });

  test("props: single-object properties and geometry go one object per update", () => {
    const geometry = { x1: 0, y1: 0, x2: 10, y2: 10 };
    const grown = { x1: 0, y1: 0, x2: 10, y2: 30 };
    const entry = {
      type: "props",
      changes: [
        { id: 1, before: { label: "", ...geometry }, after: { label: "a", ...grown } },
        { id: 2, before: { label: "", ...geometry }, after: { label: "a", ...grown } },
      ],
    };
    const objects = board(shape(1, { label: "a", ...grown }), shape(2, { label: "a", ...grown }));
    assert.deepEqual(plan(entry, objects, "undo").ops, [
      ["update", { op_ids: [1], ...geometry, label: "" }],
      ["update", { op_ids: [2], ...geometry, label: "" }],
    ]);
  });

  test("props: geometry is compared as a whole", () => {
    const entry = { type: "props", changes: [{ id: 1, before: { x1: 0, y1: 0, x2: 10, y2: 10 }, after: { x1: 0, y1: 0, x2: 20, y2: 10 } }] };
    // Someone else resized it since: the whole geometry is skipped, not just x2.
    const objects = board(shape(1, { x2: 20, y2: 50 }));
    assert.deepEqual(plan(entry, objects, "undo"), { ops: [], skipped: 1, missing: 0 });
  });

  test("props: a card's position becomes a move", () => {
    const card = { op_id: 7, type: "mqtt", x: 90, y: 0, w: 210 };
    const entry = { type: "props", changes: [{ id: 7, before: { w: 300, x: 0 }, after: { w: 210, x: 90 } }] };
    assert.deepEqual(plan(entry, board(card), "undo").ops, [["update", { op_ids: [7], w: 300, dx: -90 }]]);
  });
});

describe("captureProps and propChanges", () => {
  test("record only what changed, as the server normalized it", () => {
    const objects = board(shape(1), { op_id: 2, type: "stroke", color: "#000000", width: 2 });
    const captured = captureProps(objects, [1, 2, 9], ["color", "label_size"]);
    assert.deepEqual(captured, [
      { id: 1, before: { color: "#000000" } },
      { id: 2, before: { color: "#000000" } },
    ]);
    objects.get(1).color = "#ff0000";
    assert.deepEqual(propChanges(objects, captured), [{ id: 1, before: { color: "#000000" }, after: { color: "#ff0000" } }]);
  });

  test("a changed geometry keeps all four coordinates", () => {
    const objects = board(shape(1, { label: "" }));
    const captured = captureProps(objects, [1], ["label", "x1", "y1", "x2", "y2"]);
    Object.assign(objects.get(1), { label: "x", y2: 40 });
    assert.deepEqual(propChanges(objects, captured), [
      { id: 1, before: { x1: 0, y1: 0, x2: 10, y2: 10, label: "" }, after: { x1: 0, y1: 0, x2: 10, y2: 40, label: "x" } },
    ]);
  });
});

/** A History over a fake server that applies erase, restore and update to `objects`. */
function harness(objects = new Map(), { fail = null } = {}) {
  const sent = [];
  const notes = [];
  const trash = new Map();
  const request = async (event, payload) => {
    sent.push([event, payload]);
    if (fail) return fail(event, payload) ?? apply(event, payload);
    return apply(event, payload);
  };
  const apply = (event, payload) => {
    if (event === "erase") for (const id of payload.op_ids) {
      trash.set(id, objects.get(id));
      objects.delete(id);
    }
    if (event === "restore") for (const id of payload.op_ids) {
      if (!trash.has(id)) return { error: "not_restorable" };
      objects.set(id, trash.get(id));
    }
    if (event === "update") for (const id of payload.op_ids) {
      const { op_ids, dx, dy, ...props } = payload;
      Object.assign(objects.get(id), props);
    }
    return { seq: 1 };
  };
  const history = new History({ request, objects: () => objects, notify: (m) => notes.push(m), limit: 3 });
  return { history, sent, notes, objects };
}

describe("History", () => {
  test("undo then redo a create", async () => {
    const { history, sent, objects } = harness(board(shape(1)));
    history.create([1]);
    assert.equal(await history.undo(), true);
    assert.equal(objects.has(1), false);
    assert.equal(history.canRedo, true);
    assert.equal(await history.redo(), true);
    assert.equal(objects.has(1), true);
    assert.deepEqual(sent.map(([e]) => e), ["erase", "restore"]);
  });

  test("a new action empties the redo stack; the stack is capped", async () => {
    const { history } = harness(board(shape(1), shape(2)));
    history.create([1]);
    await history.undo();
    history.create([2]);
    assert.equal(history.canRedo, false);
    for (let i = 0; i < 5; i++) history.move([2], 1, 0);
    assert.equal(history.undoStack.length, 3);
  });

  test("entries with nothing left are dropped and the next one runs", async () => {
    const { history, sent } = harness(board(shape(2)));
    history.create([2]);
    history.create([1]); // erased by someone else since
    assert.equal(await history.undo(), true);
    assert.deepEqual(sent, [["erase", { op_ids: [2] }]]);
    assert.equal(history.canUndo, false);
  });

  test("not_restorable drops the entry and says so", async () => {
    const { history, notes } = harness(new Map());
    history.erase([4]); // the server's trash no longer has it
    assert.equal(await history.undo(), false);
    assert.equal(history.canUndo, false);
    assert.equal(history.canRedo, false);
    assert.match(notes[0], /no longer be undone/);
  });

  test("other errors keep the entry for another try", async () => {
    const { history, notes } = harness(board(shape(1)), { fail: () => ({ error: "rate_limited", message: "slow" }) });
    history.move([1], 3, 3);
    assert.equal(await history.undo(), false);
    assert.equal(history.canUndo, true);
    assert.deepEqual(notes, ["slow"]);
  });

  test("skipped properties are reported", async () => {
    const { history, notes, objects } = harness(board(shape(1, { color: "#ff0000" })));
    history.record({ type: "props", changes: [{ id: 1, before: { color: "#000000", width: 2 }, after: { color: "#ff0000", width: 4 } }] });
    objects.get(1).width = 8;
    await history.undo();
    assert.equal(objects.get(1).color, "#000000");
    assert.equal(objects.get(1).width, 8);
    assert.match(notes[0], /1 object was changed by someone else/);
  });

  test("one step at a time", async () => {
    const { history, sent } = harness(board(shape(1), shape(2)));
    history.create([1]);
    history.create([2]);
    const [a, b] = await Promise.all([history.undo(), history.undo()]);
    assert.deepEqual([a, b], [true, false]);
    assert.equal(sent.length, 1);
  });

  test("clear forgets everything", () => {
    const { history } = harness();
    history.create([1]);
    history.clear();
    assert.equal(history.canUndo, false);
  });
});

test("a step whose changes were all overwritten by others doesn't fall through", async () => {
  const { history, sent, notes, objects } = harness(board(shape(1, { color: "#ff0000" })));
  history.create([1]);
  history.record({ type: "props", changes: [{ id: 1, before: { color: "#000000" }, after: { color: "#ff0000" } }] });
  objects.get(1).color = "#1971c2"; // someone else
  assert.equal(await history.undo(), true);
  assert.deepEqual(sent, []);
  assert.equal(objects.has(1), true);
  assert.match(notes[0], /changed by someone else/);
  assert.equal(history.canUndo, true); // the create is still there for the next Ctrl+Z
});

test("undoing a move re-attaches the line ends it detached", () => {
  const line = { op_id: 3, type: "shape", kind: "arrow", start: null, end: { op_id: 2 } };
  const entry = { type: "move", ids: [3], dx: 10, dy: 0, detached: [{ id: 3, start: { op_id: 1 } }] };
  assert.deepEqual(plan(entry, board(line), "undo").ops, [
    ["update", { op_ids: [3], dx: -10, dy: 0 }],
    ["update", { op_ids: [3], start: { op_id: 1 } }],
  ]);
  assert.deepEqual(plan(entry, board(line), "redo").ops, [["update", { op_ids: [3], dx: 10, dy: 0 }]]);
});

test("attachments compare by value", () => {
  const objects = board({ op_id: 3, type: "shape", kind: "line", end: { op_id: 1 } });
  const captured = captureProps(objects, [3], ["end"]);
  objects.get(3).end = { op_id: 1 }; // the server's copy: equal, not identical
  assert.deepEqual(propChanges(objects, captured), []);
});
