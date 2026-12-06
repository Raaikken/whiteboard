# 01: Architecture overview

**Status:** Draft · **Related ADRs:** [0001](../adr/0001-flask-socketio-threading-mode.md),
[0002](../adr/0002-single-process-in-memory-state.md), [0003](../adr/0003-server-authoritative-seq.md),
[0004](../adr/0004-sqlite-wal-batched-writes.md)

## Goal
A single Python process on a Raspberry Pi 4 serves a canvas web app and relays drawing
operations between 10–20 browsers in real time. Boards survive restarts.

## Design

### Data flow of one op
```
 Browser A                              Pi: python -m whiteboard (1 process)
 ─────────                              ─────────────────────────────────────────────
 pointer events
   └─ batch 30–50 ms ──emit("stroke")──▶ events.py   handler thread (one per connection)
                                          │ 1. protocol.parse_stroke(payload) ─▶ error → emit("error")
                                          │ 2. registry.get(board_id)
                                          ▼
                                        board.py    Board.apply(op)   ── with board.lock ──
                                          │   assign seq / op_id, mutate objects
                                          │   storage.enqueue(op)   (in-memory buffer, no I/O)
                                          ▼
                                        events.py   ack(sender, {op_id, seq})
                                                    emit(op, to="board:<id>")  # sender included
                                                                          │
 Browser B ◀────────────────────────────────────────────────────────────┘
                                        storage.py  flusher thread: every 2 s / 200 ops
                                                    → one SQLite transaction (WAL)
```

### Module responsibilities (`src/whiteboard/`)
| Module | Owns | Must not |
|---|---|---|
| `__init__.py` | `create_app(config=None)`, `socketio = SocketIO()`, wiring, starting/stopping the flusher | contain business logic |
| `__main__.py` | `socketio.run(app, host, port)`, signal handling → final flush | |
| `config.py` | reading env vars into a typed `Config` dataclass | read env anywhere else |
| `protocol.py` | payload dataclasses, `parse_*()` validators, limits constants, error codes | touch Board or I/O |
| `events.py` | Socket.IO handlers: parse → `Board.apply` → ack/broadcast | mutate board state directly |
| `board.py` | `Board`, `BoardRegistry`, op application, compaction trigger | do I/O except through the storage interface |
| `storage.py` | SQLite connection, schema/migrations, write buffer, flusher thread, load/snapshot | know about Socket.IO |
| `routes.py` | `/`, `/b/<board_id>`, `/b/<board_id>/export.json`, `/healthz` | mutate boards |

### Threading model
- Werkzeug's threaded server, with one thread per HTTP request or WebSocket connection ([ADR 0001](../adr/0001-flask-socketio-threading-mode.md)).
- `BoardRegistry` has a lock that guards `dict[board_id, Board]` (load and evict).
- Each `Board` has its own `threading.Lock`. **Every** read or write of board state goes through it.
  No disk I/O happens while it is held. `storage.enqueue` only appends to a deque.
- Ops must reach clients in `seq` order, so the handler **acks and broadcasts while still holding the
  board lock**. This is simple and correct. In threading mode, `emit` only queues the
  message for each socket, so it is fast. If profiling ever shows contention, split it into a
  state lock and an emit lock taken hand-over-hand.
- The storage flusher is one daemon thread with its own SQLite connection.

### App lifecycle
1. `create_app()` reads the config, opens the storage (creating the schema, enabling WAL), creates the registry,
   registers routes and events, and starts the flusher.
2. A board is loaded lazily on its first `join` (snapshot + later ops from the DB). A board with no
   connected clients for `BOARD_IDLE_EVICT_S` (default 600 s) is compacted, flushed and dropped
   from memory.
3. On SIGTERM/SIGINT the server stops accepting connections, the flusher does a final flush, and the process exits.
   Under systemd and Docker, SIGTERM is the normal stop signal.

## Limits / Numbers
See [02-protocol](02-protocol.md) for payload limits and [03-board-and-op-log](03-board-and-op-log.md)
for the memory caps. Server-wide defaults: `MAX_BOARDS_IN_MEMORY = 50`,
`MAX_CONNECTIONS = 100`, `max_http_buffer_size = 64 KiB`.

## Edge cases
- Two handlers for the same board run at the same time → serialized by the board lock. Seq order = lock order.
- The board is evicted while a join is in progress → the registry lock makes load/evict atomic. A join marks the board active before releasing.
- The process is killed with SIGKILL → up to one flush interval is lost ([ADR 0004](../adr/0004-sqlite-wal-batched-writes.md)).

## Testing
Unit-test `protocol` and `board` without Flask. Test handlers with `socketio.test_client` (two
clients per board). Storage gets temp-file DB tests. See [11-testing](11-testing.md).

## Open questions
- Should `/healthz` report flusher lag (time since last successful flush)? Yes, and return 503 if it exceeds 30 s
  while ops are pending. Response: `{"status": "ok"|"degraded", "pending_ops", "last_flush_s_ago"}`.
