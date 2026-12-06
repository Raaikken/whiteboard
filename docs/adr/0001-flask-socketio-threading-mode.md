# 0001: Flask-SocketIO with `async_mode="threading"` and simple-websocket

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
The server must push board changes to ~10–20 browsers in real time from a Raspberry
Pi 4 (ARM64, 4 cores, 1–8 GB RAM). The team knows Flask. Dependencies must have ARM64
wheels or be pure Python (see CLAUDE.md, *Raspberry Pi constraints*).

Flask-SocketIO supports three async modes:
- `threading` with `simple-websocket`: pure Python, one OS thread per connection.
- `eventlet`: green threads. Effectively unmaintained, and it monkey-patches the stdlib.
- `gevent`: green threads. It needs C extensions (wheels exist, but it adds compile risk on
  some Pi OS / Python combinations) and also monkey-patches.

## Decision
Use Flask-SocketIO with `async_mode="threading"` and the `simple-websocket` package
for real WebSocket transport. Pass it explicitly in `create_app()` so it is never auto-detected.

## Consequences
- No monkey-patching. Standard `threading.Lock`, `sqlite3` and `time.sleep` behave normally.
- Each WebSocket connection holds one thread. With 20 users that is about 20 threads plus
  the flusher, which is fine on a Pi 4. It would not scale to thousands, but that is out of scope.
- Event handlers for one board can run **concurrently**, so all board mutations must take
  that board's lock (see [design/03](../design/03-board-and-op-log.md)).
- Prod runs `socketio.run(app, allow_unsafe_werkzeug=True)` through Werkzeug's threaded server.
  That is acceptable on a trusted LAN behind systemd. Revisit if internet exposure is ever in scope.

## Alternatives considered
- **eventlet**: deprecated upstream, and its monkey-patching complicates sqlite3 and testing.
- **gevent / gevent-websocket**: possible compile issues on ARM, and the extra concurrency
  isn't needed at this scale.
- **Plain WebSocket (no Socket.IO)**: we would have to rebuild rooms, reconnect and acks ourselves.
- **asyncio stack (Quart, python-socketio ASGI + uvicorn)**: viable, but it moves away from
  Flask and adds uvicorn (uvloop/httptools are optional C extensions).
