# 09: Export (PNG, JSON)

**Status:** Draft · **Related ADRs:** [0006](../adr/0006-client-side-png-export.md)

## Goal
Users can save a board as an image to share, and as JSON to back it up or inspect it.

## Design

### PNG (client-side)
- Toolbar menu (download icon, or Ctrl+Shift+E): **Export view as PNG** (the current viewport at the current zoom
  and device pixel ratio), **Export whole board as PNG** (the bounding box of all objects plus a 32-unit margin, at
  2×; an empty board falls back to the view) and **Download JSON**. Implemented in `static/js/export.js`.
- Render into an offscreen canvas with the same `render.js` code and a white background (not transparent), then call
  `canvas.toBlob(cb, "image/png")` → `URL.createObjectURL` → `<a download="board-<id>-<timestamp>.png">`.
- Size: `scale = min(2, MAX_EXPORT_PX / max(w, h))` with `MAX_EXPORT_PX = 8192`. This stays
  under browser canvas limits (iOS Safari is the strictest at about 16 M pixels in total, so also cap at `w*h ≤ 16e6`).

### JSON (server)
- `GET /b/<board_id>/export.json` → `{"v": PROTOCOL_VERSION, "board_id", "seq", "exported_at", "objects": [...], "settings": {...}}`, which has the
  same object shape as the snapshot ([02](02-protocol.md)). `Content-Disposition: attachment`.
- It reads the in-memory board under its lock if the board is loaded. Otherwise it loads from the DB without registering
  the board, so exports don't keep boards resident.
- 404 if the board doesn't exist.

### MQTT messages (M7, M8)
Client-side Markdown ([14](14-mqtt-message-card.md)) and AsyncAPI YAML export (hidden from the menu until validated), plus AsyncAPI import, which
sends ordinary `mqtt` ops ([15](15-asyncapi.md)).

### JSON import (deferred)
`POST /b/<id>/import.json` into an empty board is a candidate for later. It would need the same validation
as the protocol and a size cap. It is not in M5.

## Edge cases
- An empty board → a PNG of the viewport with a white background, and JSON with `objects: []`.
- A huge board → it is scaled down. Show a toast with the export scale if it is below 1.
- An export during a live drawing session → open strokes are included as-is.

## Testing
- Route tests: JSON export for a loaded board, an unloaded (DB-only) board, and a missing board (404). The export matches the snapshot.
- PNG: an e2e scenario checks the sizes of both exports and the canvas-limit scaling, and the menu's JSON link.
  Look at the image itself by hand ([11](11-testing.md) checklist).
