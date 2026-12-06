# 0006: PNG export is rendered client-side

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
Users want to save a board as an image. Server-side rendering would need Pillow or
Cairo (C libraries, CPU and RAM on the Pi) and a second renderer that must match the canvas
renderer pixel for pixel.

## Decision
PNG export runs in the browser: render the board into an offscreen `<canvas>` sized to the
content bounds (or the current view), call `canvas.toBlob("image/png")`, and download it.
The server provides only **JSON export** (`GET /b/<id>/export.json`) for the raw board state.

## Consequences
- No imaging dependencies on the Pi, and only one renderer to maintain (the client).
- An export needs a browser. There is no headless or cron PNG export unless one is added later.
- Very large boards are limited by the browser's maximum canvas size. The client scales down to fit
  (see [design/09](../design/09-export.md)).

## Alternatives considered
- **Pillow on the server**: ARM wheels exist, but the duplicate renderer and the CPU cost make it not worth it.
- **SVG export**: possible later, also client-side.
