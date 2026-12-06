# 0004: SQLite in WAL mode with batched writes

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
Boards must survive reboots. The Pi stores data on an SD card, which wears out under many
small writes and has poor random-write latency. A busy board can produce 20–30 stroke
batches per second per user. One transaction per event could mean hundreds of fsyncs per second.

## Decision
- Store data in SQLite (stdlib `sqlite3`, no extra dependency) with `journal_mode=WAL` and
  `synchronous=NORMAL`.
- Accepted ops are appended to an in-memory **write buffer**. A single background flusher
  thread writes the buffer in **one transaction**, every `FLUSH_INTERVAL_S` (default 2 s) or once
  `FLUSH_MAX_OPS` ops are pending (default 200), whichever comes first.
- Always flush on clean shutdown (SIGTERM/SIGINT, `atexit`), on board eviction, and
  after compaction.
- Handlers never touch SQLite directly. Only `storage.py` does.

## Consequences
- A hard crash or power loss can lose up to about 2 s of ops. This is accepted. Clients that
  are still connected re-sync from the server after it restarts, so work that was only ever
  local disappears visibly rather than silently.
- With WAL and `synchronous=NORMAL`, committed transactions are durable against an application
  crash. On power loss the most recent transaction may roll back, but the DB is never corrupted.
- The writer is a single thread, so there is no SQLite lock contention. Readers (board load,
  JSON export) can run concurrently under WAL.
- Docker: the DB must live on a volume, and `docker stop` must deliver SIGTERM to Python
  (exec-form CMD) so that the final flush runs. See [0009](0009-optional-docker-container.md).

## Alternatives considered
- **Write per event**: simplest, but it wears the SD card and adds latency on the handler threads.
- **JSON files per board**: rewrites the whole file on every flush and risks torn writes.
- **Postgres/Redis**: extra services and RAM on the Pi for no gain at this scale.
