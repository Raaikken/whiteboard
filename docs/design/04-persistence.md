# 04: Persistence (SQLite)

**Status:** Draft · **Related ADRs:** [0004](../adr/0004-sqlite-wal-batched-writes.md),
[0005](../adr/0005-op-log-with-snapshot-compaction.md)

## Goal
Boards survive restarts and power loss (minus at most one flush interval) while SD-card
writes stay few and batched.

## Design

### Schema (`storage.py`, version tracked with `PRAGMA user_version`)
```sql
CREATE TABLE boards (
  id          TEXT PRIMARY KEY,
  created_at  REAL NOT NULL,
  updated_at  REAL NOT NULL,
  last_seq    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE ops (
  board_id    TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  type        TEXT NOT NULL,          -- stroke_start | stroke_append | ... | clear
  data        TEXT NOT NULL,          -- JSON of the applied op
  created_at  REAL NOT NULL,
  PRIMARY KEY (board_id, seq)
) WITHOUT ROWID;
CREATE TABLE snapshots (
  board_id    TEXT PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  data        TEXT NOT NULL,          -- JSON: {"objects": [...], "settings": {...}}  (z-order; settings since M8)
  created_at  REAL NOT NULL
);
```
`snapshots_backup` has the same columns as `snapshots` and holds the board as it was just before
its last `clear` ([08](08-erase-clear-undo.md)). It is written in the same transaction as the `clear` op.

Pragmas when a connection opens: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`,
`busy_timeout=5000`. Migrations are a list of SQL scripts indexed by `user_version` and applied at startup.

### Write path
- `enqueue(board_id, op)` appends to a `collections.deque`. It is thread-safe and does no I/O.
- The flusher thread wakes on `threading.Event` (set when the buffer exceeds `FLUSH_MAX_OPS`)
  or on timeout `FLUSH_INTERVAL_S`. It drains the deque and writes one transaction:
  `INSERT INTO ops ...` (executemany) and `UPSERT boards.last_seq/updated_at`.
- The same tick also performs pending compactions ([03](03-board-and-op-log.md)) and idle evictions.
  Each compaction flushes first. An op still buffered when a snapshot is taken is written after the
  snapshot with a `seq` it already covers; such rows are ignored on load (only `seq > snapshot.seq` is
  replayed) and deleted by the next compaction.
- Eviction (idle timeout, or LRU when `MAX_BOARDS_IN_MEMORY` is reached) flushes and compacts while
  holding the registry lock, so a concurrent join can't reload the board from stale data.
- If a write fails (disk full, I/O error), log it to stderr/journald, keep the ops in the buffer,
  retry with backoff, and mark `/healthz` unhealthy after 30 s of failures.
- `close()` sets the stop flag, does a final flush, runs `PRAGMA wal_checkpoint(TRUNCATE)`, and closes the connection.

### Read path
`load_board(id)` → the snapshot row (if any) + `SELECT ops WHERE seq > snapshot.seq ORDER BY seq`.
Replaying them through the same apply logic produces the materialized state. Reads use a separate,
short-lived connection, which WAL allows alongside the writer.

### SD-card write budget
At the defaults, a busy board writes one transaction every 2 s (≈ 43 k/day worst case, far less when idle).
WAL auto-checkpoint stays at the default (1000 pages). There is no `VACUUM` at runtime;
`python -m whiteboard vacuum` reclaims space and should be run while the server is stopped.

## Limits / Numbers
`FLUSH_INTERVAL_S = 2.0`, `FLUSH_MAX_OPS = 200`, `MAX_BUFFERED_OPS = 50_000` (above this, reject new ops
with `server_error` rather than run out of memory).

## Edge cases
- SIGKILL or power loss → lose ≤ `FLUSH_INTERVAL_S` of ops. Clients reconnect, get a snapshot, and visibly lose those strokes.
- The DB file is missing or the path is not writable → fail fast at startup with a clear message (systemd/Docker will restart-loop, and the message is visible in the journal).
- The DB was created by a newer schema version → refuse to start.
- Docker: `WHITEBOARD_DB=/data/whiteboard.db` on a volume. The `-wal` and `-shm` files must be on the same filesystem, so don't bind-mount only the `.db` file.

## Testing
Use a temp-dir DB (`tmp_path`). Test round trips (apply → flush → new Storage → load equals the original),
flush on the size trigger and on the timer (with an injectable clock and interval), flush on close, compaction deleting ops,
migrations from `user_version=0`, and that a failing write keeps the buffer.

## Open questions
- Should we delete boards that have been unused for N days? No automatic deletion. Add an admin CLI later.
