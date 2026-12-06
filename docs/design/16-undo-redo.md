# 16: Undo and redo

**Status:** Implemented in M9 (2026-12-05). **Related:** [08](08-erase-clear-undo.md),
[ADR 0013](../adr/0013-undo-with-server-trash-and-restore.md), [ADR 0003](../adr/0003-server-authoritative-seq.md)

## Goal
Each person can take back their own last actions (Ctrl+Z) and redo them (Ctrl+Shift+Z / Ctrl+Y) on a shared
board, without undoing anyone else's work and without the clients ever disagreeing about the board.

## Design

### Scope: per user, per tab
- The history lives in the browser tab, in memory. It holds only actions this tab made, and is lost on reload.
- At most **100** undo entries; the oldest drops off.
- One **user action is one entry**, however many ops it sends: a whole eraser drag, a drag-move, a marquee
  restyle of 1 200 objects (three `update` ops), a Ctrl+D duplicate, an AsyncAPI import of 300 cards.
- An entry is recorded only after the server has acked its op(s). An action that failed isn't recorded.
- Any new action empties the redo stack.
- `clear` is **not** undoable through history (it affects everyone; the `restore-clear` CLI stays the way back).
  When a `clear` op arrives, every client drops its undo and redo history, and the server empties
  its trash. After a clear, old entries would only bring back fragments of a board that everyone just wiped.

### What each action records, and its inverse
| Action | Ops sent | Undo | Redo |
|---|---|---|---|
| Create (pen, shape, text, MQTT card, duplicate, import) | `stroke`/`shape`/`text`/`mqtt` | `erase {op_ids}` | `restore {op_ids}` |
| Erase (eraser, Delete key) | `erase` | `restore {op_ids}` | `erase {op_ids}` |
| Move | `update {dx, dy}` | `update {-dx, -dy}` | `update {dx, dy}` |
| Change properties (color, width, fill, size, text, label, kind, resize, MQTT fields, card width) | `update {props}` | `update` with the previous values | `update` with the new values |

Create and erase both round-trip through the server's **trash** (below), so a redone object keeps its
original `op_id` and its place in the z-order. The history never has to remap ids.

**Property changes** record, per object, the values before and after, captured from local state just before the
request is sent. Before is captured then, and not at ack time, because ops are echoed before the ack
([ADR 0003](../adr/0003-server-authoritative-seq.md)). Undo groups objects whose previous values are identical
into one `update` each (most often a single op), split into chunks of `MAX_UPDATE_IDS`. Geometry
written by grow-to-fit together with a label ([13](13-shapes-and-labels.md)) is part of the same entry.

### Concurrent edits by others
Undo changes only what you changed, and doesn't overwrite what someone else changed since:
- **Moves** are relative, so the inverse delta is applied even if someone else moved the object afterwards. Their
  move is kept.
- **Property changes:** for each object and property, undo applies the old value only if the current value still
  equals the value you set. If someone else changed it since, that property is skipped. Redo uses the same
  rule in reverse.
- **Objects that no longer exist** (erased by someone else) are skipped. An entry whose objects are all gone (or
  already as the step would leave them) is dropped, and the next one is tried. Undo never silently does nothing.
- **An entry where everything was changed again by someone else** uses up the step: it is dropped, the toast says
  so, and nothing is sent. It does *not* fall through to the entry before, which could otherwise erase the
  object the user just failed to recolor.
- Undoing a create erases the object even if others have edited it since. Redo brings back that edited version.
- When something was skipped, a toast says so: "2 objects were changed by someone else and were left as they are."

### Server: trash and `restore`
`erase` moves the removed objects into a per-board, **in-memory trash** instead of dropping them. `restore`
moves them back:

```
client → server   restore {op_ids: [int, ...]}                  (1–MAX_RESTORE_IDS ids)
ack               {seq, op_ids: [restored ids]}  or  {seq: null} if none could be restored
broadcast         restore {seq, author, objects: [full object dicts, as in the snapshot]}
```

- Only ids that are in the trash and not on the board are restored; the rest are ignored, like `erase` does.
- A restored object keeps its `op_id` and returns to its z-order position, which is **op_id order**: every object
  is created with `op_id = seq`, `update` never reorders, and `restore-clear` already relies on this. Server and
  client insert the object before the first object with a higher id. Board size makes the O(n) reinsert cheap.
  Attached lines ([17](17-attached-lines.md)) add an `attached` list to the `restore` broadcast. A future "bring to front" feature would break op_id order, and would then need an explicit z field. ADR 0013
  notes this.
- A stroke that was still open when it was erased comes back closed.
- `restore` counts against `MAX_OBJECTS_PER_BOARD` (`board_full`) and the op rate limit like any create.
- The broadcast and the logged op carry the **full objects**, so replay after a restart and late joiners never
  depend on the trash. The trash only has to exist when the `restore` is first applied.
- The incoming `restore` message is tiny (ids only), so the 64 KiB `MAX_MESSAGE_BYTES` cap on received messages
  doesn't limit how big a stroke can be brought back. The outgoing broadcast can be large, as snapshots
  already are.

**Trash lifetime and size.**
- The trash is never persisted, which keeps SD-card writes unchanged. It is lost when the server restarts or the board is evicted.
  Undoing an erase after that fails with `not_restorable`, and the client shows "That can no longer be undone" and
  drops the entry.
- `clear` empties the trash.
- Replaying the op log at load doesn't fill the trash. Until the first new erase it is empty.
- Caps: `TRASH_MAX_OBJECTS = 1 000` and `TRASH_MAX_POINTS = 100 000` per board, oldest evicted first.
  That is ≈ 0.8 MB per board at most (float32 points), and ≈ 40 MB across 50 loaded boards in the worst case,
  within the 400 MB `MemoryMax`.

### Client
- New module `static/js/history.js`: the `History` class (`record(entry)`, `create`/`erase`/`move`,
  `capture`/`commit` for property changes, `undo()`, `redo()`, `clear()`, `canUndo`/`canRedo`) and the pure
  `plan(entry, objects, direction)` that computes the ops. It doesn't touch the DOM (the app passes in `request`,
  `notify` and `describe`), so it is unit-tested with `node --test`.
- An action that changes properties and then grows shapes to fit (a label size or kind change on several shapes)
  captures the geometry too and records once, after the last update.
- The tools (`tools.js` pen, `shape.js`, `text.js`, `label.js`, `mqtt.js`, `select.js`, `eraser.js`) and
  `asyncapi-ui.js` call `app.history.record(...)` after a successful ack.
- `state.js` handles the `restore` event by inserting the objects in op_id order.
- Undo and redo are **sequential**: the next Ctrl+Z waits until the previous one has been acked. Key repeat
  is ignored while one is in flight.
- **Keys:** Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z and Ctrl+Y redo. They are not intercepted while a text editor,
  label editor, MQTT editor or dialog has focus, where the browser's own text undo applies.
- **Toolbar:** undo and redo buttons, disabled when their stack is empty (touch devices have no keyboard).
- **Reconnect:** the history survives a reconnect to the same board. Entries whose objects are gone are skipped as
  above. Joining another board empties it.

### Protocol changes
- New event `restore` (client→server and server→client), new error code `not_restorable` (only
  when none of the ids is in the trash and none is on the board. If they are already back, the ack is `{seq: null}`).
- `MAX_RESTORE_IDS = 500` (same as `MAX_ERASE_IDS`).
- `PROTOCOL_VERSION` 4 → 5: old clients can't handle the new event.
- `erase` and `update` are unchanged.

## Limits / Numbers
| Name | Value | Note |
|---|---|---|
| Undo entries per tab | 100 | |
| `MAX_RESTORE_IDS` | 500 | as `MAX_ERASE_IDS` |
| `TRASH_MAX_OBJECTS` | 1 000 per board | |
| `TRASH_MAX_POINTS` | 100 000 per board | ≈ 0.8 MB |

## Edge cases
- **Undo a stroke that someone else already erased:** the entry has nothing left to do, so it is dropped and the
  next entry is undone (see Concurrent edits).
- **Two people restore the same object:** the first wins, and the second gets `{seq: null}`.
- **Undo a move that would now leave the board** (someone else moved it near the edge): the server rejects it
  with `invalid_payload`, the toast shows the reason, and the entry stays on the undo stack.
- **Undo of a 300-card import:** one `erase` op (≤ 500 ids). Redo is one `restore`.
- **Undo while your own stroke is still being drawn:** not possible. The pen tool records the entry only after `end`.
- **Restore when the board is full:** `board_full`. The entry stays on the stack.
- **Server restart between erase and undo:** `not_restorable`; see Trash lifetime.

## Testing
- Board unit tests: erase fills the trash; restore puts the objects back in op_id order (first, middle, last);
  restore of unknown, present and evicted ids; trash caps and FIFO eviction; clear empties the trash; restore
  survives replay from the op log (and compaction) without a trash; `board_full` on restore.
- Protocol tests: `parse_restore` (types, empty, too many ids).
- Event tests: two-client restore (A erases, A restores, B receives the full objects and B's state matches); a no-op
  restore takes no seq; `not_restorable`.
- JS unit tests (`tests/js/history.test.mjs`): inverse ops for each action type, grouping of identical previous
  values, the skip-if-changed rule, stack limits, and redo cleared by a new action.
- e2e: draw, undo, redo across two tabs. Move and restyle, then undo with another tab changing one object in
  between. Erase, undo (restore keeps z-order). Keyboard shortcuts are inert inside the text editor.

## Open questions
None.

Resolved (2026-12-05):
- The history is per tab and in memory: it survives reconnects, not reloads.
- Undo skips properties that someone else changed since, and says so in a toast. Moves are always undone (relative).
- The trash is in memory only, with the caps above. Undoing an erase doesn't survive a restart or eviction.
- A `clear` wipes everyone's undo and redo history and the server's trash.
