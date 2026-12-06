# 0002: Single process, board state in memory

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
Socket.IO room membership, session IDs and our `Board` objects (op log, locks) all
live in Python memory. Several worker processes would each hold their own copy, and
broadcasts from one would not reach clients connected to another unless a message
queue (Redis etc.) sits between them. One Pi serving 10–20 users does not need that.

## Decision
Run exactly **one process with one worker**. The board registry, the locks and the
Socket.IO server state are in-memory singletons owned by the app created in `create_app()`.
This applies to every deployment form: bare `python -m whiteboard`, systemd, and Docker
([0009](0009-optional-docker-container.md)).

## Consequences
- Simple code: a dict of `Board` objects guarded by a registry lock.
- The process is a single point of failure. A restart drops connections and may lose the
  unflushed write buffer (see [0004](0004-sqlite-wal-batched-writes.md)). Clients reconnect and
  receive a fresh snapshot.
- Never add gunicorn/uwsgi workers, a `--workers` flag, Docker `deploy.replicas > 1`, or
  a second container pointing at the same DB.
- Horizontal scaling would need a message queue (`message_queue=` in Flask-SocketIO)
  and shared board state. That is explicitly out of scope.

## Alternatives considered
- **Multiple workers + Redis message queue**: needs Redis on the Pi, sticky sessions, and
  cross-process seq assignment. Overkill.
