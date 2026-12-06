# Design docs

Read the relevant design doc before implementing a feature. When a decision changes, add a new ADR
(or mark the old one *Superseded*) rather than silently editing history. Values marked
*Proposed* are defaults awaiting confirmation. Change them in the doc first, then in code.

## Design (features and subsystems)
| Doc | Summary | Status |
|---|---|---|
| [01 Architecture](design/01-architecture.md) | Data flow, module responsibilities, threading and locks, app lifecycle | Draft |
| [02 Protocol](design/02-protocol.md) | Socket.IO events, payload schemas, limits, error codes | Draft |
| [03 Board and op log](design/03-board-and-op-log.md) | `Board.apply`, op semantics, caps, compaction, memory budget | Draft |
| [04 Persistence](design/04-persistence.md) | SQLite schema, WAL, batched flusher, load path, SD-card budget | Draft |
| [05 Join and sync](design/05-join-and-sync.md) | Join and snapshot, seq gap handling, reconnect, board ids | Draft |
| [06 Client canvas](design/06-client-canvas.md) | JS modules, view transform, rendering, stroke batching, tools | Draft |
| [07 Cursors and presence](design/07-cursors-presence.md) | Ephemeral cursors, throttling, presence events | Draft |
| [08 Erase, clear, undo](design/08-erase-clear-undo.md) | Object eraser, clear with backup, undo later | Draft |
| [09 Export](design/09-export.md) | Client-side PNG, server JSON export | Draft |
| [10 Deployment (Pi)](design/10-deployment-pi.md) | Env config, systemd unit, Docker option, resource budget | Draft |
| [11 Testing](design/11-testing.md) | Test layout, fixtures, two-client pattern, Docker test run, load test | Draft |
| [12 Roadmap](design/12-roadmap.md) | Milestones M0–M10 and decisions to confirm | Draft |
| [13 Shapes and labels](design/13-shapes-and-labels.md) | Diagram shape kinds, labels in shapes and on lines, resize, change kind | Draft |
| [14 MQTT message card](design/14-mqtt-message-card.md) | MQTT message object: fields, topic rules, typed payload notation, conflict warnings, editor, Markdown export | Implemented (M7) |
| [15 AsyncAPI](design/15-asyncapi.md) | AsyncAPI 3.0 export and import of MQTT cards, typed notation ↔ JSON Schema | Implemented (M8); export hidden until validated |
| [16 Undo and redo](design/16-undo-redo.md) | Per-tab history, inverse ops, server trash and `restore`, concurrent-edit rules | Implemented (M9) |
| [17 Attached lines](design/17-attached-lines.md) | Line and arrow ends attached to box shapes, anchors, server-computed endpoints | Implemented (M10) |

## Architecture decision records
| ADR | Decision | Status |
|---|---|---|
| [0001](adr/0001-flask-socketio-threading-mode.md) | Flask-SocketIO, threading mode + simple-websocket | Accepted |
| [0002](adr/0002-single-process-in-memory-state.md) | Single process, in-memory board state | Accepted |
| [0003](adr/0003-server-authoritative-seq.md) | Server assigns `seq`/`op_id`. No CRDTs | Accepted |
| [0004](adr/0004-sqlite-wal-batched-writes.md) | SQLite WAL with batched writes | Accepted |
| [0005](adr/0005-op-log-with-snapshot-compaction.md) | Op log + snapshot compaction, hard caps | Accepted |
| [0006](adr/0006-client-side-png-export.md) | PNG export rendered client-side | Accepted |
| [0007](adr/0007-vanilla-js-no-build.md) | Vanilla JS, vendored Socket.IO client, no build | Accepted |
| [0008](adr/0008-src-whiteboard-package-layout.md) | `src/whiteboard/` package layout | Accepted |
| [0009](adr/0009-optional-docker-container.md) | Docker as an optional run and test environment | Accepted |
| [0010](adr/0010-batched-op-broadcasts.md) | Batch op broadcasts per board tick | Rejected |
| [0011](adr/0011-mqtt-message-card.md) | MQTT messages as self-contained cards, not device connectors | Accepted |
| [0012](adr/0012-vendor-js-yaml.md) | Vendor js-yaml for AsyncAPI, loaded on demand | Accepted |
| [0013](adr/0013-undo-with-server-trash-and-restore.md) | Undo through a server-side trash and a `restore` op | Accepted |
| [0014](adr/0014-attached-line-ends.md) | Attached line ends; the server owns endpoint coordinates | Accepted |

New ADRs: copy [adr/template.md](adr/template.md) and use the next number.
