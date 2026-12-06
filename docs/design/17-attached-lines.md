# 17: Lines attached to shapes

**Status:** Implemented in M10 (2026-12-05). **Related:** [13](13-shapes-and-labels.md),
[16](16-undo-redo.md), [ADR 0014](../adr/0014-attached-line-ends.md), [ADR 0011](../adr/0011-mqtt-message-card.md)

## Goal
A line or arrow drawn between two boxes stays connected when either box is moved or resized, so a diagram can
be rearranged without redrawing its connections. Today the ends are fixed coordinates, and moving a box leaves its
arrows pointing at empty space.

## Design

### What can attach
- **Ends:** each end of a `line` or `arrow` shape can be attached on its own. One end can be attached and the
  other free.
- **Targets:** Only **box shapes** (`rect`, `roundrect`, `ellipse`, `diamond`, `cylinder`, `cloud`).
  - **Not MQTT cards:** their height comes from text measured in the browser, so the server can't compute a
    point on them. ADR 0011 also keeps cards self-contained.
  - **Not text, strokes or other lines.**
  - These can be added later without changing how existing attachments are stored.
- **Same box at both ends:** Refused (`invalid_payload`). A loop back to the same box has no
  sensible straight-line drawing.

### Anchors
An attached end has a target and an anchor:
- **Floating** (default): the end sits where the straight line from the target's center towards the other end
  crosses the target's outline. As either box moves, the end slides around the outline. This is what you want
  for most diagrams.
- **Fixed:** the end sits at a fixed point of the target, given as fractions `fx, fy` of its box (0–1). The UI
  offers the four side midpoints (`0.5,0`, `1,0.5`, `0.5,1`, `0,0.5`). The protocol accepts any
  fraction, so more points can be offered later without a protocol change.

### Data
A line shape gets two optional fields, `start` (the `x1,y1` end) and `end` (the `x2,y2` end):

```
start: null | {op_id: int, fx?: number, fy?: number}     fx and fy together, each 0–1; absent = floating
end:   same
```

- **Where they appear:** in `shape` create, in `update` (exactly one line in `op_ids`, like geometry), and in
  every snapshot and export.
- **Refused** (`invalid_payload`): on box kinds, on a target that doesn't exist or isn't a box shape, and on
  the line's own id.
- **Old data:** objects saved without these fields load as `null`.

### Server-owned endpoint coordinates
The server keeps `x1..y2` of an attached line up to date. The stored coordinates are always meaningful: for
export, for hit-testing a line whose target is gone, and for clients that don't follow attachments.
- **Fixed end:** `(bx1 + fx·(bx2−bx1), by1 + fy·(by2−by1))` of the target's box.
- **Floating end:** where the segment from the target's center to the *other end's reference point* leaves the
  target's **box** (the rectangle; the client refines this to the real outline when it draws). The reference point
  is the other target's center if the other end is attached, otherwise the other end's coordinates. If the
  reference point is inside the box, it is the center itself.
- **When it's computed:** whenever a target's geometry changes. That is a move (`update dx/dy`), a resize
  (`update x1..y2`), a `restore` of the target ([16](16-undo-redo.md)), or a change to `start`/`end` itself. The
  client's coordinates for an attached end are ignored and replaced.
- **No extra messages:** the recomputed lines ride in the **same broadcast** as the op that caused them, as an
  `attached` list:

  ```
  update {seq, author, op_ids, dx, dy, ..., attached: [{op_id, x1, y1, x2, y2, start, end}, ...]}
  ```

  Each entry carries the line's attachments too, so a detach caused by a move (below) travels the same way.
  Clients apply the list as-is. Nothing is derived twice, so server and clients can't drift through rounding.
  This keeps one outgoing message per op (ADR 0010).
- **Reverse index:** the server keeps `target op_id → set of line ids` per board, rebuilt on load and kept
  current on create, update, erase, restore and clear. A move then touches only the lines it affects, not all
  20 000 objects.

### Moving, erasing and restoring
- **Moving a box:** its attached lines follow.
- **Moving a selection with both the line and its targets:** everything moves together and stays attached.
- **Moving a line on its own:** Each attached end whose target is **not** in the same move **detaches**
  (the server sets it to `null`). The line moves as dragged. Keeping it attached would mean the line can't move
  at all.
- **Dragging an end handle:** a single line, `update {x2, y2, end}`.
  - Dropping onto a box attaches the end, floating.
  - Dropping onto one of the box's four anchor dots attaches it fixed.
  - Dropping elsewhere, or holding Alt, leaves it free.
- **Erasing a target:** The line stays, and its end keeps the reference (a dangling attachment). The
  line is drawn to its last stored coordinates. If the target is restored by undo ([16](16-undo-redo.md)), the end
  is attached again automatically. Ids are never reused, so a dangling reference can't point to a different object
  later.
- **Erasing a line:** nothing special.
- **Clear:** nothing special.
- **Changing kind:**
  - box → box keeps the attachments, and fixed fractions still apply.
  - line ↔ arrow keeps the attachments.
- **Duplicate** (Ctrl+D): the copy of a line is attached to the copies of its targets when they are duplicated
  together. Otherwise the copy is free, at the original's drawn coordinates. The client sends the targets first,
  so it knows their new ids.

### Client
- **Drawing:** a floating end is drawn on the target's actual outline:
  - analytic for `ellipse` and `diamond`
  - the box for `rect`, `roundrect` and `cylinder`
  - the ellipse inscribed in the box for `cloud`.

  Arrowheads and line labels use the drawn segment, so an arrow touches the outline and its label stays at the
  visible midpoint. Fixed ends and dangling ends are drawn at their stored coordinates.
- **Live preview:** while a box is dragged locally, its attached lines are drawn from the preview position, so they
  follow the drag before the server has answered.
- **Shape tool:** starting or ending a line over a box attaches that end.
  - While drawing, the box under the pointer is highlighted and shows its four anchor dots.
  - Alt prevents attaching.
- **Selection:** a selected line shows its ends as handles. An attached end is drawn as a filled dot.
- **Caches:** `bbox` and hit-testing use the drawn segment. A line's cached bbox is invalidated when one of its
  targets changes, through a client-side reverse index.
- **Undo** ([16](16-undo-redo.md)):
  - Moving a box needs nothing new: undoing the move moves the box back, and the server moves the lines.
  - A move that detached ends records the old `start`/`end`, and undo puts them back with one
    `update {start, end}` per line.
  - Attaching and detaching by dragging an end are ordinary property changes.

### Protocol changes
- **`shape`:** optional `start` and `end`, for line kinds only.
- **`update`:**
  - new properties `start` and `end`, exactly one id, line kinds only
  - geometry updates of attached ends are recomputed by the server
  - the broadcast gains `attached`, which is omitted when empty.
- **`restore`** ([16](16-undo-redo.md)) also carries `attached` for lines whose target came back.
- **`PROTOCOL_VERSION`:** 5 → 6. M9 takes it to 5, and old clients can't handle `start`/`end` or `attached`.

## Limits / Numbers
| Name | Value | Note |
|---|---|---|
| Lines per target | no limit beyond `MAX_OBJECTS_PER_BOARD` | |
| `fx`, `fy` | 0–1, rounded to 0.001 | |
| Anchor dots offered in the UI | 4 side midpoints | |
| Snap distance to an anchor dot | 10 screen px | tuning value |

## Edge cases
- **Two users move both targets of one line at once:** each move recomputes the line from the server's current
  state, and the later op wins. Both clients end up identical, because the broadcasts carry the coordinates.
- **A target is moved while someone else is dragging the line's end:** the end-drag update arrives later and
  replaces the attachment. The last write wins, as for other properties.
- **Both targets overlap**, or the line is shorter than the gap between outlines: the floating ends meet or cross.
  The line is drawn as computed, and nothing is hidden.
- **Moving a target would push an attached end beyond `COORD_MAX`:** this can't happen, because the end stays
  within its target's box, which the move check already keeps inside the board.
- **A line attached to a target that is then turned into a line kind:** not possible, because kind changes
  between box and line are refused (doc 13).
- **Old clients:** they get the reload banner (`PROTOCOL_VERSION` 6), so they never see `attached`.

## Testing
- **Protocol:** parsing `start`/`end` (types, fraction range, fx without fy, on a box kind), and the single-id rule
  for `update`.
- **Board:**
  - fixed and floating endpoint math (reference point inside the box, both ends attached)
  - moving a target, or a target and its line together
  - moving a line alone detaches it
  - resize
  - erasing a target leaves a dangling end, and restoring it attaches the end again
  - the reverse index after replay, compaction and clear
  - an `attached` list on the broadcast, with no extra op or seq
- **Two-client:** A moves a box and B receives one `update` carrying `attached`. B's line coordinates match the server snapshot.
- **JS unit tests:** outline intersection for each box kind (pure function in `shapes.js`).
- **e2e:**
  - draw two boxes and an arrow between them, move a box, and the other tab sees the arrow follow
  - attach to an anchor dot
  - Alt-draw stays free
  - drag a line away to detach it, then undo
  - erase and undo a target.

## Open questions
None.

Resolved (2026-12-05):
- Only box shapes can be targets. MQTT cards, text, strokes and lines can't (ADR 0011 stands).
- Moving a line on its own detaches the ends whose targets aren't in the same move. Undo attaches them again.
- Erasing a target leaves its lines in place with a dangling attachment. Restoring the target attaches them again.
- Both anchor types: floating, plus fixed points at the four side midpoints.
