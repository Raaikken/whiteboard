# 06: Client canvas app

**Status:** Draft · **Related ADRs:** [0007](../adr/0007-vanilla-js-no-build.md)

## Goal
Drawing feels smooth locally (no waiting on the network), other users' drawing appears within about
100 ms on the LAN, and the client sends a small number of events.

## Design

### Files (`src/whiteboard/static/`)
```
js/main.js        bootstrap: read board id from page, wire modules
js/net.js         Socket.IO connection, join/rejoin, emit with ack, lastSeq/gap handling
js/state.js       local board model: objects Map (op_id → obj), z-order array, pending ops
js/render.js      canvas drawing: full redraw + incremental stroke drawing
js/shapes.js      shape kinds: outlines, text boxes, label wrapping and grow-to-fit (doc 13)
js/payload.js     typed payload notation: parser, classification, Format, highlighting (doc 14; pure)
js/mqtt-model.js  MQTT topic rules, conflict detection, Markdown export (doc 14; pure)
js/mqtt-card.js   MQTT card layout and drawing (doc 14)
js/asyncapi.js    AsyncAPI 3 export/import and typed ↔ JSON Schema mapping (doc 15; pure)
js/asyncapi-ui.js AsyncAPI export dialog, file import, progress and report (doc 15)
js/history.js     per-tab undo/redo: entries, inverse ops, the skip-if-changed rule (doc 16; pure)
js/geometry.js    hit testing
js/view.js        pan/zoom, screen↔board transforms, devicePixelRatio
js/tools.js       pen, pointer event handling (pan, pinch); tools/*.js: shape, text, label,
                  editor (shared textarea), eraser, select (move, resize handles, kind change,
                  Ctrl+D duplicate), mqtt (the MQTT tool and message editor), attach (line ends
                  attaching to box shapes: snapping, hint, previews; doc 17)
js/cursors.js     remote cursor overlay
js/export.js      PNG (toBlob), JSON and MQTT Markdown download
vendor/js-yaml.mjs YAML for AsyncAPI, loaded on first use (ADR 0012)
css/app.css
vendor/socket.io.min.js
```

### Coordinates and view
- The view state is `{scale, offsetX, offsetY}`. `toBoard(sx, sy) = ((sx - offsetX)/scale, (sy - offsetY)/scale)`.
- The canvas backing store is sized to `clientWidth * devicePixelRatio`. The base transform is applied once per frame.
- Zoom with the wheel or a pinch around the pointer, clamped to `0.1 – 10`. Pan with space+drag, middle mouse, or two fingers.

### Rendering
- Two canvas layers: **base** (all committed objects, redrawn only on change or view change) and
  **overlay** (in-progress local stroke or shape preview, remote open strokes, cursors).
- `requestAnimationFrame` loop with a dirty flag. Never redraw on every pointer event.
- Strokes are drawn as quadratic-curve-smoothed polylines with `lineCap/lineJoin = "round"`.
- Culling: skip objects whose cached bounding box is outside the viewport.

### Sending strokes
- Pointer Events (`pointerdown/move/up`, `setPointerCapture`). Use `getCoalescedEvents()` for smoothness.
- Points are converted to board space and decimated (drop points less than 0.5 screen px from the previous one).
- On `pointerdown`, emit `stroke start` with the first point(s) and await the ack → `op_id`.
- Every 40 ms, flush buffered points as `stroke append`. While
  `op_id` is still unknown, keep buffering. Over 256 points → split into several appends.
- On `pointerup`, flush the remainder and then send `stroke end`.

### Optimistic local state
The local stroke is drawn immediately in the overlay from local points. Its committed copy is built from
the server's stream (own ops are echoed), and stays hidden in the base layer until the stroke's `end` is
acked; then the overlay copy is dropped. If an ack carries an error (`board_full`, `unknown_object`),
discard the local stroke and show a toast.
Shapes and text are sent once, on completion. The local preview is shown until the ack arrives.

### Tools (M1–M3b, M6)
Pen (color and width presets), rectangle, ellipse, line, arrow, text (click → inline `<textarea>` → commit
on blur or Ctrl+Enter), object eraser (hit-test against bounding boxes, then the distance to segments), pan, select/move/edit (M3b: click or marquee-select, drag previews locally, and one `update {op_ids, dx, dy}` is sent on drop. With a selection, the color, width and fill pickers send `update` with that property, and double-clicking a text object opens the inline editor, which sends `update {op_ids: [id], text}`. Open strokes can't be selected), and clear
(with a confirm dialog). Shapes: Shift draws squares and circles, or snaps lines to 45°; the
**Fill** toggle (F) fills rectangles and ellipses with a light tint of the stroke color (75% toward
white). Text size follows the width preset (2 → 16, 4 → 24, 8 → 36, 16 → 56). Zoom to fit: Shift+1
or the toolbar button; the first load fits too, but only zooms out. Keyboard shortcuts: V (select), P, R, O, L, A, T, M (MQTT), E, H/space, F (fill), Shift+1 (fit), Ctrl+0
(reset view), Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y (undo, redo; also toolbar buttons, [16](16-undo-redo.md)); with the select tool, Delete/Backspace erases the selection and Escape clears it.
Shift-click adds to or removes from the selection, and a marquee selects every object whose bounding
box it touches. Clicking existing text with the text tool edits it, like double-clicking with the
select tool.

### Diagram shapes (M6, [13](13-shapes-and-labels.md))
- **Shape flyout:** a single toolbar button shows the last kind used. Clicking it selects that kind and opens
  a grid of all eight kinds. With the select tool and shapes selected, the grid changes their kind instead.
- **Labels:**
  - **Opening the editor:** double-click a shape (or anywhere inside a box) with the select tool, press Enter
    with one shape or text selected, or click inside a box with the text tool.
  - **Saving:** Escape, Ctrl+Enter or a click outside saves; Enter inserts a newline.
  - **Size:** the width preset also sets the label size (2 → 14, 4 → 16, 8 → 24, 16 → 36).
- **Resize:** one selected shape shows handles, 8 around a box or one at each end of a line. Shift keeps the
  proportions, or snaps a line to 45°.
- **Grow to fit:** a box never gets shorter than its label needs. When a label, label size or kind change makes
  the label taller, the client measures it and sends the grown geometry. For one shape this is in the same
  `update`; for a multi-selection it follows as one geometry update per shape.

### MQTT message cards (M7, [14](14-mqtt-message-card.md))
- **Tool:** M, or the card button. A click opens the message editor (an HTML panel) at that spot; Save creates
  the card. Double-click a card with the select tool, or press Enter with one card selected, to edit it.
- **Editor:** topic with live validation, QoS segmented control, retain, sender and receiver (with `<datalist>`
  suggestions of the board's devices), rate, payload with line numbers, live status and Format, notes. Ctrl+Enter
  saves, Escape cancels. Saving sends only the changed fields; remote changes update untouched fields.
- **Card:** height follows the content at the card's width, and is cached on the object with the parsed
  payload. Narrower than 80 px on screen, only the frame, header band and topic are drawn.
- **Resize:** one selected card shows handles on its left and right edges (width only, `update {w}`, plus `dx`
  for the left handle).
- **Conflicts:** computed client-side on each render from all cards; cards in conflict get a ⚠ header badge.
- **Duplicate:** Ctrl+D (select tool) copies the selection 16 units down and right, as ordinary create ops, and
  selects the copies. Requests are paced to stay under the server's op rate cap.
- **Unit tests:** `payload.js` and `mqtt-model.js` have no DOM dependencies and run under Node
  (`just test-js`, `tests/js/`).

## Limits / Numbers
Stroke batch interval 40 ms. Cursor throttle 50 ms ([07](07-cursors-presence.md)). Target 60 fps for up to
about 5 k objects on screen on a mid-range laptop. Measure on a Pi's own Chromium too, as a kiosk use case.

## Edge cases
- A touch device scrolls the page while drawing → set `touch-action: none` on the canvas.
- The window is resized or the DPR changes → resize the backing store and mark it dirty.
- Disconnected → show a "reconnecting…" banner and disable the tools. Rejoin replaces local state ([05](05-join-and-sync.md)).
- A remote op arrives for an object the local user is erasing → the server order wins, and the UI just re-renders.

## Testing
No JS test framework is installed (no build step). Keep the logic modules (`state.js`, `view.js` math)
free of DOM access so they *could* be run under `node --test` later. For now, run a manual
checklist in `docs/design/11-testing.md` with two browser windows.

## Open questions
- Should there be pressure-sensitive width (stylus)? No in v1.
- Should there be a minimap or "zoom to fit"? Add zoom-to-fit in M3. No minimap in v1.
