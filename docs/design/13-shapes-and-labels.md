# 13: Diagram shapes and labels

**Status:** Implemented in M6 (2026-12-05).

## Goal
Draw system and IoT diagrams: boxes for devices, brokers, databases and services, with text inside them,
and lines and arrows that carry a label. Today text is a separate object that has to be placed and moved by
hand next to the shape it describes.

## Design

### Shape kinds
| Kind | Geometry | Use | New |
|---|---|---|---|
| `rect` | box `x1,y1,x2,y2` | device, component | |
| `roundrect` | box | process, service | ✓ |
| `ellipse` | box | state, actor | |
| `diamond` | box (vertices at edge midpoints) | decision | ✓ |
| `cylinder` | box (top cap ellipse is 15 % of the height, max 40 units) | database, broker, queue | ✓ |
| `cloud` | box (fixed bumpy outline scaled to the box) | cloud service, internet | ✓ |
| `line`, `arrow` | from `x1,y1` to `x2,y2` | connection, data flow | |

The box kinds share one geometry, so moving and resizing them are the same code path. `fill`, `color` and `width`
work as before for every kind.

### Labels
Every shape gets two optional fields:
- `label`: 0–`MAX_LABEL_LEN` chars. Newlines are allowed, and other control characters are rejected, as for
  text objects. An empty string means no label.
- `label_size`: font size in board units, in `TEXT_SIZE_RANGE`, default 16.

The label is drawn in the shape's `color` with the same font as text objects. No separate label color.

**Layout in box kinds.** The label is word-wrapped to the width of the shape's *text box* and centered
horizontally and vertically within it. Words longer than the width are broken. The text box per kind is:
- `rect` and `roundrect`: the box inset by 8 units.
- `ellipse` and `cloud`: the inscribed rectangle, about 71 % of each axis.
- `diamond`: the middle 50 % of each axis.
- `cylinder`: the body below the top cap, inset by 8 units.

**Growing to fit.** A box shape grows so its label always fits:
- **Width:** the label is wrapped to the current width, which is never changed automatically.
- **Height:** if the wrapped label is taller than the text box, the shape grows downward, with the top edge
  fixed, until it fits.
- **Never shrinks on its own:** a shorter label leaves the shape at its size. The user can resize it smaller,
  but no smaller than the label needs.
- **Who computes the size:** the client that changes the label measures it and sends the new geometry in the
  same op (`update {op_ids: [id], label, x1, y1, x2, y2}`). Every client then draws the same stored size, even
  if browsers measure fonts slightly differently.
- **Label size and kind changes:** on several shapes, the change is sent as one `update`, followed by one
  geometry update for each shape that now needs to grow. On a single shape, the grown geometry goes in the same
  `update`.
- **What triggers it:** growing happens when the label, `label_size` or `kind` changes, or when a resize would
  make the shape too small. It never happens when a remote op is merely received.
- **Lines and arrows** never grow.

**Layout on lines and arrows.** The label is centered on the midpoint of the segment and drawn horizontally (not
rotated). It wraps only at explicit newlines. A white pad behind it (4 units around the text) keeps the line from
running through the text.

### Editing labels
- **Opening the editor:** double-click a shape with the select tool, or press Enter with one shape selected.
  With the text tool, a click inside a box shape edits that shape's label instead of creating a new text object.
- **The editor itself:** it reuses the inline text editor, a textarea overlay. For box kinds it is placed over the
  shape's text box and centered; for lines and arrows, at the midpoint.
- **Saving:** Enter inserts a newline, and Escape or a click outside saves. The edit is sent as
  `update {op_ids: [id], label}`. Saving an empty label removes it.
- **New shapes:** the editor doesn't open automatically after a shape is drawn, so drawing several boxes in a
  row stays quick.

### Resizing (new, needed for labels)
- **Handles:** when exactly one shape is selected, it shows handles: 8 around a box kind, or one at each end of a
  line or arrow.
- **Dragging:** dragging a handle previews locally. On release the client sends
  `update {op_ids: [id], x1, y1, x2, y2}` with all four coordinates. If a box handle is dragged past the opposite
  edge, the client swaps coordinates so that x1 ≤ x2 and y1 ≤ y2 stay true for box kinds. Shift keeps the aspect
  ratio.
- **Minimum size:** a box can't be resized smaller than its label needs, so the handle stops there.
- **Scope:** only shapes (and MQTT card width, [14](14-mqtt-message-card.md)) can be resized. Text objects keep
  using `size`.

### Changing kind
`update {kind}` switches a shape between box kinds (for example rect → diamond), or between `line` and
`arrow`. Switching between a box kind and a line kind is rejected (`invalid_payload`), because the meaning of
`x1..y2` differs. A selection can change kind in one op.

### Toolbar
The toolbar is a single row, so the shape button becomes a flyout listing all eight kinds. The last kind used
stays selected, and the existing shape shortcuts are unchanged. Label size goes in the same control as text
size, and applies to the selected shapes (`update {label_size}`).

## Protocol changes ([02](02-protocol.md) is updated when this is implemented)
- `shape`: `kind` accepts `roundrect`, `diamond`, `cylinder` and `cloud`. Optional `label` (default `""`) and
  `label_size` (default 16) are added.
- `update` gets new properties:

  | Property | Applies to | Ids |
  |---|---|---|
  | `label` | shapes | exactly one (like `text`) |
  | `label_size` | shapes | any number |
  | `x1`, `y1`, `x2`, `y2` | shapes; all four together | exactly one |
  | `kind` | shapes, within the same family (box or line) | any number |

  A geometry update follows the same coordinate rules as creation. If the property only allowed with one id
  is sent with more ids, or the target isn't a shape, the update is `invalid_payload`.
- `PROTOCOL_VERSION` becomes 2. Browser tabs still running the old client get `protocol_version` and the
  reload banner when they reconnect.
- Snapshot and export objects always carry `label` and `label_size`.

## Storage
- **No schema change:** ops and snapshots are stored as JSON payloads.
- **Old data:** shape objects saved before this change have no `label` or `label_size`, and they load with
  the defaults. A test loads such a snapshot.

## Limits / Numbers
| Constant | Value |
|---|---|
| `MAX_LABEL_LEN` | 500 chars |
| Label size | `TEXT_SIZE_RANGE` (6–400), default 16 |
| Label inset in box kinds | 8 units |
| Label pad on lines and arrows | 4 units |

## Edge cases
- **Concurrent edits:** two users edit the same label at once, and the last write wins for the whole label.
  This matches text objects.
- **Shape erased mid-edit:** the editor closes and the edit is dropped, with a short notice.
- **Shape moved or resized mid-edit:** the editor follows the shape's new text box.
- **Narrow shapes:** the label wraps and the shape grows taller (see Growing to fit). Very long single words are
  broken to fit the text box width.
- **Label measured on another client:** a client that didn't make the edit never resizes the shape itself.
  If its fonts measure slightly larger, the label may overflow by a few units, which is acceptable.
- **Zero-size shapes:** a resize that collapses a box kind to zero width or height is subject to the same rule
  as creating such a shape.
- **Hit-testing:** a shape with a label is hit anywhere inside its box, even without a fill. Otherwise the
  label could not be selected by clicking it.

## Testing
- **Parsing:** for the new kinds, `label` (length, control characters), `label_size`, and each new `update`
  property: single-id rules, geometry with all four coordinates, kind family.
- **Two-client tests:** create a labeled diamond; update its label, geometry and kind; check the receiver
  sees the normalized op.
- **Board:** an old snapshot without labels loads; changing between box and line kinds is rejected; a
  geometry update outside `COORD_MAX` is rejected.
- **e2e:**
  - draw a cylinder and type a label, and check the other client sees it
  - resize with a handle, which stops at the label's minimum size
  - typing a long label grows the shape, and the other client sees the same size
  - click with the text tool inside a rect to edit its label
  - label an arrow
  - the PNG export contains the label pixels.

## Open questions
- Should lines and arrows attach to shapes so they follow when the shape moves (connectors)? Yes: implemented in
  [17](17-attached-lines.md) (M10). [ADR 0011](../adr/0011-mqtt-message-card.md)
  explains why message cards don't need it.

Resolved (2026-12-05):
- The label has no separate color and no alignment options.
- Box shapes grow to fit their label (see Growing to fit).
