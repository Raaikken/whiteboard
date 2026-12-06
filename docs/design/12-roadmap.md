# 12: Roadmap and milestones

**Status:** Draft. Each milestone ends with `just check` green and the docs updated.

| Milestone | Scope | Docs |
|---|---|---|
| **M0 Scaffold** ✅ | `pyproject.toml` (package `whiteboard` in `src/`, package data for static/templates, ruff + pytest config). `requirements.txt` (Flask, Flask-SocketIO, simple-websocket). `requirements-dev.txt` (pytest, ruff, python-socketio[client] for the load test). Empty modules, `create_app()`, `/healthz`, `python -m whiteboard`, `conftest.py`, one smoke test. Vendored Socket.IO JS client. **The Docker image first builds here.** | [ADR 0008](../adr/0008-src-whiteboard-package-layout.md), [ADR 0009](../adr/0009-optional-docker-container.md) |
| **M1 Live strokes** ✅ | `join`/`snapshot`, `stroke` start/append/end, in-memory `Board` + registry, client pen tool + rendering + pan/zoom, gap detection and rejoin | [02](02-protocol.md), [03](03-board-and-op-log.md), [05](05-join-and-sync.md), [06](06-client-canvas.md) |
| **M2 Persistence** ✅ | SQLite schema + migrations, write buffer + flusher, load on join, compaction, idle eviction, shutdown flush | [04](04-persistence.md), [ADR 0004](../adr/0004-sqlite-wal-batched-writes.md), [ADR 0005](../adr/0005-op-log-with-snapshot-compaction.md) |
| **M3 Content tools** ✅ | `shape`, `text`, `erase`, `clear` (+ clear backup), board index page, zoom-to-fit | [08](08-erase-clear-undo.md) |
| **M3b Edit objects** ✅ | `update` op: move any closed object by an offset and change its color, width, fill, text size or text. Select/move tool and inline text editing. Anyone can edit any object | [02](02-protocol.md), [03](03-board-and-op-log.md) |
| **M4 Presence** ✅ | `cursor`, `presence`, names/colors, server-side rate caps | [07](07-cursors-presence.md) |
| **M5 Export + deploy** ✅ (verified on the Pi 4: load test, systemd unit, reboot. Not yet checked: journald compose override, Docker not installed) | JSON export route, PNG export, systemd unit + `deploy/README.md`, journald compose override verified on the Pi, load test | [09](09-export.md), [10](10-deployment-pi.md), [11](11-testing.md) |
| **M6 Diagram shapes** ✅ | Shape kinds `roundrect`, `diamond`, `cylinder` and `cloud`. Labels inside box shapes and on lines and arrows, with inline label editing; box shapes grow to fit their label. Resize handles (`update` geometry), changing kind, shape flyout in the toolbar. `PROTOCOL_VERSION` 2 | [13](13-shapes-and-labels.md) |
| **M7 MQTT message cards** ✅ | `mqtt` object and event, topic validation, typed payload notation (parser, Format, highlighting), card rendering and badges, conflict warnings, message editor with device and topic suggestions, per-field updates, width resize, Ctrl+D duplicate, Markdown export. `PROTOCOL_VERSION` 3 | [14](14-mqtt-message-card.md), [ADR 0011](../adr/0011-mqtt-message-card.md) |
| **M8 AsyncAPI** ✅ | Vendored js-yaml, AsyncAPI 3.0 YAML export (board-wide or per device, MQTT bindings, `x-whiteboard` layout), `info.version` as a board setting (`settings` op), import with typed ↔ JSON Schema mapping and an import report. `PROTOCOL_VERSION` 4. The export menu item is hidden until the output passes the AsyncAPI validator | [15](15-asyncapi.md), [ADR 0012](../adr/0012-vendor-js-yaml.md) |
| **M9 Undo/redo** ✅ | Per-tab undo/redo history for creates, erases, moves and property changes. Server-side trash and `restore` op that keep `op_id` and z-order, toolbar buttons and shortcuts. `PROTOCOL_VERSION` 5 | [16](16-undo-redo.md), [ADR 0013](../adr/0013-undo-with-server-trash-and-restore.md) |
| **M10 Attached lines** ✅ | Line and arrow ends attach to box shapes (floating or at side midpoints) and follow them. The server recomputes endpoints and sends them in the same broadcast (`attached`). Detach on moving a line alone; dangling ends attach again on restore. `PROTOCOL_VERSION` 6 | [17](17-attached-lines.md), [ADR 0014](../adr/0014-attached-line-ends.md) |
| **Later** | JSON import, delta resync, SVG export | [08](08-erase-clear-undo.md) |

Out of scope (per CLAUDE.md): auth, internet exposure/TLS, multi-process scaling, CRDTs, frontend frameworks.

## Confirmed decisions (2026-12-05)
All *Proposed* defaults were reviewed and accepted. The ones that most affect M1:
1. Boards are created on their first join by any valid id ([05](05-join-and-sync.md)).
2. Objects are erased whole, with no pixel eraser ([08](08-erase-clear-undo.md)).
3. Coordinates are quantized to 0.01, and points are stored as float32 ([02](02-protocol.md), [03](03-board-and-op-log.md)).
4. Ack and broadcast happen under the board lock ([01](01-architecture.md)).
5. The payload limit numbers ([02](02-protocol.md)).
6. Moving and editing objects is required (M3b, after M3): `update` moves by offset and changes color, width, fill, text size and text. Anyone can edit any object, and strokes still being drawn can't be edited (`object_open`).
7. No CI ([11](11-testing.md)).

