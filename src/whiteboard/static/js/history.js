// Per-tab undo and redo (docs/design/16-undo-redo.md). No DOM access: the app passes in how to send a
// request and how to tell the user something, so this module is unit-tested with `node --test`.
//
// An entry is one user action, however many ops it sent:
//   {type: "create", ids}            undo: erase      redo: restore
//   {type: "erase", ids}             undo: restore    redo: erase
//   {type: "move", ids, dx, dy, detached?}  undo: -dx, -dy, then re-attach   redo: dx, dy
//     (detached: [{id, start?, end?}], the line ends the move detached, docs/design/17-attached-lines.md)
//   {type: "props", changes: [{id, before, after}]}  property values per object
// Ids never change: erased objects wait in the server's trash, and `restore` brings them back
// with their op_id and z-order.

export const HISTORY_LIMIT = 100;
export const MAX_IDS = 500; // MAX_ERASE_IDS, MAX_RESTORE_IDS and MAX_UPDATE_IDS on the server

const GEOMETRY = ["x1", "y1", "x2", "y2"];
// Properties an update may only send for one object at a time (protocol.SINGLE_TARGET_PROPS).
const SINGLE_TARGET = new Set(["text", "label", ...GEOMETRY, "topic", "sender", "receiver", "rate", "payload", "notes"]);

const chunks = (ids) => {
  const out = [];
  for (let i = 0; i < ids.length; i += MAX_IDS) out.push(ids.slice(i, i + MAX_IDS));
  return out;
};
const round2 = (v) => Math.round(v * 100) / 100;
/** Property values are primitives, or small objects (a line end's attachment). */
const same = (a, b) => a === b || (typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b));

/** The values of `keys` that `obj` has. */
function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (k in obj) out[k] = obj[k];
  return out;
}

/** Keys that are compared and changed together: the geometry, or a single property. */
function groups(keys) {
  const out = [];
  const geometry = keys.filter((k) => GEOMETRY.includes(k));
  if (geometry.length) out.push(geometry);
  for (const k of keys) if (!GEOMETRY.includes(k)) out.push([k]);
  return out;
}

/** Before values of `keys` for each existing object in `ids`: pass to `propChanges` after the edit. */
export function captureProps(objects, ids, keys) {
  const captured = [];
  for (const id of ids) {
    const obj = objects.get(id);
    if (obj) captured.push({ id, before: pick(obj, keys) });
  }
  return captured;
}

/** What actually changed since `captureProps`, read from the (server-normalized) state. */
export function propChanges(objects, captured) {
  const changes = [];
  for (const { id, before } of captured) {
    const obj = objects.get(id);
    if (!obj) continue;
    const keys = Object.keys(before);
    const diff = groups(keys).filter((g) => g.some((k) => !same(obj[k], before[k]))).flat();
    if (!diff.length) continue;
    changes.push({ id, before: pick(before, diff), after: pick(obj, diff) });
  }
  return changes;
}

/**
 * The ops that undo (or redo) `entry` against the current `objects`.
 * Returns {ops: [[event, payload], ...], skipped, missing}: `skipped` counts objects with a property
 * someone else changed since (left alone), `missing` objects that no longer exist.
 */
export function plan(entry, objects, direction) {
  const undo = direction === "undo";
  const ops = [];
  let skipped = 0;
  let missing = 0;
  const present = (ids) => {
    const out = ids.filter((id) => objects.has(id));
    missing += ids.length - out.length;
    return out;
  };
  const erase = (ids) => chunks(present(ids)).forEach((c) => ops.push(["erase", { op_ids: c }]));
  const restore = (ids) => chunks(ids.filter((id) => !objects.has(id))).forEach((c) => ops.push(["restore", { op_ids: c }]));

  if (entry.type === "create") (undo ? erase : restore)(entry.ids);
  else if (entry.type === "erase") (undo ? restore : erase)(entry.ids);
  else if (entry.type === "move") {
    const s = undo ? -1 : 1;
    for (const c of chunks(present(entry.ids))) ops.push(["update", { op_ids: c, dx: s * entry.dx || 0, dy: s * entry.dy || 0 }]);
    // Undo puts back the attachments the move detached, unless the end was attached again since.
    for (const { id, ...ends } of undo ? (entry.detached ?? []) : []) {
      const line = objects.get(id);
      const set = Object.fromEntries(Object.entries(ends).filter(([k]) => line && line[k] == null));
      if (Object.keys(set).length) ops.push(["update", { op_ids: [id], ...set }]);
    }
  } else if (entry.type === "props") {
    const shared = new Map(); // same values for several objects → one update
    for (const { id, before, after } of entry.changes) {
      const obj = objects.get(id);
      if (!obj) {
        missing++;
        continue;
      }
      const [from, to] = undo ? [after, before] : [before, after];
      const set = {};
      let othersChanged = false;
      for (const g of groups(Object.keys(to))) {
        if (g.every((k) => same(obj[k], from[k]))) for (const k of g) set[k] = to[k];
        else othersChanged = true;
      }
      if (othersChanged) skipped++;
      if (!Object.keys(set).length) continue;
      // Positions travel as a move (a card resized from its left edge moves too).
      if ("x" in set) set.dx = round2(set.x - obj.x);
      if ("y" in set) set.dy = round2(set.y - obj.y);
      delete set.x;
      delete set.y;
      if (!set.dx) delete set.dx;
      if (!set.dy) delete set.dy;
      if (!Object.keys(set).length) continue;
      const alone = "dx" in set || "dy" in set || Object.keys(set).some((k) => SINGLE_TARGET.has(k));
      if (alone) {
        ops.push(["update", { op_ids: [id], ...set }]);
      } else {
        const key = JSON.stringify(Object.entries(set).sort());
        if (!shared.has(key)) shared.set(key, { set, ids: [] });
        shared.get(key).ids.push(id);
      }
    }
    for (const { set, ids } of shared.values()) for (const c of chunks(ids)) ops.push(["update", { op_ids: c, ...set }]);
  }
  return { ops, skipped, missing };
}

function skippedText(n) {
  return `${n === 1 ? "1 object was" : `${n} objects were`} changed by someone else and left as they are.`;
}

export class History {
  /**
   * @param {object} opts
   * @param {(event: string, payload: object) => Promise<object>} opts.request  send an op, resolve to its ack
   * @param {() => Map} opts.objects  the current board objects
   * @param {(message: string) => void} [opts.notify]  show a short message
   * @param {(ack: object) => string} [opts.describe]  text for an error ack
   * @param {() => void} [opts.onChange]  the stacks changed (enable or disable buttons)
   */
  constructor({ request, objects, notify = () => {}, describe = (ack) => ack.message || ack.error, onChange = () => {}, limit = HISTORY_LIMIT }) {
    Object.assign(this, { request, objects, notify, describe, onChange, limit });
    this.undoStack = [];
    this.redoStack = [];
    this.busy = false;
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }

  get canRedo() {
    return this.redoStack.length > 0;
  }

  /** Record a finished action. A new action empties the redo stack. */
  record(entry) {
    this.undoStack.push(entry);
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack = [];
    this.onChange();
  }

  create(ids) {
    if (ids.length) this.record({ type: "create", ids: [...ids] });
  }

  erase(ids) {
    if (ids.length) this.record({ type: "erase", ids: [...ids] });
  }

  move(ids, dx, dy, detached = []) {
    if (!ids.length || !(dx || dy)) return;
    this.record({ type: "move", ids: [...ids], dx, dy, ...(detached.length && { detached }) });
  }

  /** Call before sending a property change; pass the result to `commit` once it was acked. */
  capture(ids, keys) {
    return captureProps(this.objects(), ids, keys);
  }

  commit(captured) {
    const changes = propChanges(this.objects(), captured);
    if (changes.length) this.record({ type: "props", changes });
  }

  /** Forget everything, e.g. after the board was cleared. */
  clear() {
    this.undoStack = [];
    this.redoStack = [];
    this.onChange();
  }

  undo() {
    return this.step("undo");
  }

  redo() {
    return this.step("redo");
  }

  /** Undo or redo the most recent entry that still has something to do. Resolves to true if one ran. */
  async step(direction) {
    if (this.busy) return false;
    this.busy = true;
    const [from, to] = direction === "undo" ? [this.undoStack, this.redoStack] : [this.redoStack, this.undoStack];
    try {
      let dropped = false;
      while (from.length) {
        const entry = from.pop();
        const { ops, skipped } = plan(entry, this.objects(), direction);
        if (!ops.length && skipped) {
          // Everything it changed was changed again by someone else: this step is used up, and
          // the next Ctrl+Z goes on to the entry before (it must not run on its own).
          this.notify(skippedText(skipped));
          return true;
        }
        if (!ops.length) {
          dropped = true; // everything it touched is gone or already as it was: try the next one
          continue;
        }
        const failure = await this.run(ops);
        if (failure?.error === "not_restorable") {
          this.notify(`That can no longer be ${direction === "undo" ? "undone" : "redone"}.`);
          return false;
        }
        if (failure) {
          from.push(entry); // try again later
          this.notify(this.describe(failure));
          return false;
        }
        to.push(entry);
        if (skipped) this.notify(skippedText(skipped));
        return true;
      }
      if (dropped) this.notify(`Nothing left to ${direction}: those objects are gone.`);
      return false;
    } finally {
      this.busy = false;
      this.onChange();
    }
  }

  /** Send the ops in order; resolves to the first error ack, or null. */
  async run(ops) {
    for (const [event, payload] of ops) {
      const ack = await this.request(event, payload);
      if (ack?.error) return ack;
    }
    return null;
  }
}
