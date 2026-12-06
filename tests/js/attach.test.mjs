// Attached line geometry (docs/design/17-attached-lines.md). Run with `just test-js` (node --test).

import assert from "node:assert/strict";
import { test } from "node:test";

import { attachedEnds, outlinePoint } from "../../src/whiteboard/static/js/shapes.js";

const box = (kind, x1, y1, x2, y2) => ({ type: "shape", kind, x1, y1, x2, y2 });
const near = (a, b) => assert.ok(a.every((v, i) => Math.abs(v - b[i]) < 1e-9), `${a} ≈ ${b}`);

test("floating ends meet each kind's outline", () => {
  near(outlinePoint(box("rect", 0, 0, 100, 100), { op_id: 1 }, [300, 50]), [100, 50]);
  near(outlinePoint(box("rect", 0, 0, 100, 100), { op_id: 1 }, [300, 150]), [100, 70]);
  // Along the diagonal an ellipse is crossed inside the box corner, a diamond further in.
  const r = 50 / Math.SQRT2;
  near(outlinePoint(box("ellipse", 0, 0, 100, 100), { op_id: 1 }, [200, 200]), [50 + r, 50 + r]);
  near(outlinePoint(box("cloud", 0, 0, 100, 100), { op_id: 1 }, [200, 200]), [50 + r, 50 + r]);
  near(outlinePoint(box("diamond", 0, 0, 100, 100), { op_id: 1 }, [200, 200]), [75, 75]);
  near(outlinePoint(box("diamond", 0, 0, 100, 100), { op_id: 1 }, [300, 50]), [100, 50]);
});

test("fixed ends and the other end inside the box", () => {
  near(outlinePoint(box("ellipse", 0, 0, 100, 40), { op_id: 1, fx: 0.5, fy: 1 }, [0, 0]), [50, 40]);
  near(outlinePoint(box("rect", 0, 0, 100, 100), { op_id: 1 }, [20, 30]), [50, 50]);
});

test("attachedEnds aims each floating end at the other shape", () => {
  const objects = new Map([
    [1, box("rect", 0, 0, 100, 100)],
    [2, box("ellipse", 300, 0, 400, 100)],
  ]);
  const get = (id) => objects.get(id);
  const line = { kind: "arrow", x1: 0, y1: 0, x2: 0, y2: 0, start: { op_id: 1 }, end: { op_id: 2 } };
  assert.deepEqual(attachedEnds(line, get), { x1: 100, y1: 50, x2: 300, y2: 50 });
  // A missing target: that end is drawn at its stored point; with no target at all, null.
  assert.deepEqual(attachedEnds({ ...line, end: { op_id: 9 }, x2: 500, y2: 50 }, get), { x1: 100, y1: 50, x2: 500, y2: 50 });
  assert.equal(attachedEnds({ ...line, start: null, end: { op_id: 9 } }, get), null);
});
