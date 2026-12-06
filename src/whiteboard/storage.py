"""SQLite persistence with batched writes (docs/design/04-persistence.md, docs/adr/0004).

Handlers never touch SQLite: ``Board.apply`` calls ``enqueue`` (a deque append), and one
flusher thread writes the buffer in a single transaction every ``flush_interval`` seconds
or once ``flush_max_ops`` ops are pending, plus on ``close``.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .board import Applied

log = logging.getLogger(__name__)

FLUSH_INTERVAL_S = 2.0
FLUSH_MAX_OPS = 200
MAX_BUFFERED_OPS = 50_000
UNHEALTHY_AFTER_S = 30.0

Payload = dict[str, Any]

MIGRATIONS: list[str] = [
    # 1: initial schema
    """
    CREATE TABLE boards (
      id          TEXT PRIMARY KEY,
      created_at  REAL NOT NULL,
      updated_at  REAL NOT NULL,
      last_seq    INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE ops (
      board_id    TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      seq         INTEGER NOT NULL,
      type        TEXT NOT NULL,
      data        TEXT NOT NULL,
      created_at  REAL NOT NULL,
      PRIMARY KEY (board_id, seq)
    ) WITHOUT ROWID;
    CREATE TABLE snapshots (
      board_id    TEXT PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
      seq         INTEGER NOT NULL,
      data        TEXT NOT NULL,
      created_at  REAL NOT NULL
    );
    CREATE TABLE snapshots_backup (
      board_id    TEXT PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
      seq         INTEGER NOT NULL,
      data        TEXT NOT NULL,
      created_at  REAL NOT NULL
    );
    CREATE INDEX boards_updated ON boards(updated_at DESC);
    """,
]
SCHEMA_VERSION = len(MIGRATIONS)


class StorageError(RuntimeError):
    """The database cannot be opened or has an unsupported schema."""


@dataclass(frozen=True)
class StoredBoard:
    board_id: str
    last_seq: int
    snapshot_seq: int
    objects: list[Payload]
    ops: list[tuple[str, Payload]]  # (event, payload) with seq > snapshot_seq, in order
    settings: dict[str, str] = field(default_factory=dict)  # as of the snapshot


@dataclass(frozen=True)
class BoardInfo:
    id: str
    updated_at: float  # unix time


@dataclass(frozen=True)
class _Pending:
    board_id: str
    seq: int
    event: str
    payload: Payload
    created_at: float
    backup: list[Payload] | None


def _dumps(value: object) -> str:
    return json.dumps(value, separators=(",", ":"))


class Storage:
    def __init__(
        self,
        path: Path,
        *,
        flush_interval: float = FLUSH_INTERVAL_S,
        flush_max_ops: int = FLUSH_MAX_OPS,
        max_buffered: int = MAX_BUFFERED_OPS,
        clock: Callable[[], float] = time.monotonic,
        wallclock: Callable[[], float] = time.time,
    ) -> None:
        self.path = path
        self.flush_interval = flush_interval
        self.flush_max_ops = flush_max_ops
        self.max_buffered = max_buffered
        self.clock = clock
        self.wallclock = wallclock
        self._buffer: deque[_Pending] = deque()
        self._conn: sqlite3.Connection | None = None
        self._write_lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._last_success = clock()
        self._failing = False

    # ------------------------------------------------------------ lifecycle

    def open(self) -> None:
        try:
            self._conn = self._connect()
            self._migrate(self._conn)
        except sqlite3.Error as e:
            raise StorageError(f"cannot open database {self.path}: {e}") from e

    def start(self, on_tick: Callable[[], None] | None = None) -> None:
        """Start the flusher thread. ``on_tick`` runs after each flush (compaction, eviction)."""
        self._thread = threading.Thread(
            target=self._run, args=(on_tick,), name="whiteboard-flusher", daemon=True
        )
        self._thread.start()

    def close(self) -> None:
        """Stop the flusher, write everything still buffered, and close the database."""
        if self._conn is None:
            return
        self._stop.set()
        self._wake.set()
        if self._thread is not None and self._thread is not threading.current_thread():
            self._thread.join(timeout=10)
        written = self.flush()
        with self._write_lock:
            conn, self._conn = self._conn, None
            if conn is not None:
                try:
                    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                finally:
                    conn.close()
        log.info("final flush ok: %d op(s) written, %d still pending", written, len(self._buffer))

    # ------------------------------------------------------------ write path

    def has_capacity(self) -> bool:
        return len(self._buffer) < self.max_buffered

    def enqueue(self, board_id: str, applied: Applied) -> None:
        self._buffer.append(
            _Pending(
                board_id=board_id,
                seq=applied.payload["seq"],
                event=applied.event,
                payload=applied.payload,
                created_at=self.wallclock(),
                backup=applied.backup,
            )
        )
        if len(self._buffer) >= self.flush_max_ops:
            self._wake.set()

    def flush(self) -> int:
        """Write all buffered ops in one transaction. Returns how many were written."""
        with self._write_lock:
            if self._conn is None:
                return 0
            items: list[_Pending] = []
            while self._buffer:
                items.append(self._buffer.popleft())
            if not items:
                self._last_success = self.clock()
                return 0
            try:
                self._write(self._conn, items)
            except sqlite3.Error:
                # Keep the ops and retry on the next tick (docs/design/04-persistence.md).
                self._buffer.extendleft(reversed(items))
                if not self._failing:
                    log.exception("flush failed; %d op(s) kept for retry", len(items))
                self._failing = True
                return 0
            if self._failing:
                log.info("flush recovered")
            self._failing = False
            self._last_success = self.clock()
            return len(items)

    def _write(self, conn: sqlite3.Connection, items: list[_Pending]) -> None:
        boards: dict[str, tuple[int, float]] = {}
        for item in items:
            boards[item.board_id] = (item.seq, item.created_at)
        with conn:
            conn.executemany(
                """
                INSERT INTO boards (id, created_at, updated_at, last_seq) VALUES (?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  updated_at = excluded.updated_at,
                  last_seq = max(last_seq, excluded.last_seq)
                """,
                [(bid, ts, ts, seq) for bid, (seq, ts) in boards.items()],
            )
            conn.executemany(
                "INSERT OR REPLACE INTO ops (board_id, seq, type, data, created_at)"
                " VALUES (?, ?, ?, ?, ?)",
                [(i.board_id, i.seq, i.event, _dumps(i.payload), i.created_at) for i in items],
            )
            backups = [i for i in items if i.backup]
            conn.executemany(
                "INSERT OR REPLACE INTO snapshots_backup (board_id, seq, data, created_at)"
                " VALUES (?, ?, ?, ?)",
                [
                    (i.board_id, i.seq - 1, _dumps({"objects": i.backup}), i.created_at)
                    for i in backups
                ],
            )

    def write_snapshot(
        self,
        board_id: str,
        seq: int,
        objects: list[Payload],
        settings: dict[str, str] | None = None,
    ) -> None:
        """Persist a compacted snapshot and drop the ops it covers (one transaction)."""
        data = _dumps({"objects": objects, "settings": settings or {}})
        now = self.wallclock()
        with self._write_lock:
            conn = self._require_conn()
            with conn:
                conn.execute(
                    """
                    INSERT INTO boards (id, created_at, updated_at, last_seq) VALUES (?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET last_seq = max(last_seq, excluded.last_seq)
                    """,
                    (board_id, now, now, seq),
                )
                conn.execute(
                    "INSERT OR REPLACE INTO snapshots (board_id, seq, data, created_at)"
                    " VALUES (?, ?, ?, ?)",
                    (board_id, seq, data, now),
                )
                conn.execute("DELETE FROM ops WHERE board_id = ? AND seq <= ?", (board_id, seq))

    # ------------------------------------------------------------ read path

    def load_board(self, board_id: str) -> StoredBoard | None:
        with self._reader() as conn:
            row = conn.execute("SELECT last_seq FROM boards WHERE id = ?", (board_id,)).fetchone()
            if row is None:
                return None
            last_seq = row[0]
            snap = conn.execute(
                "SELECT seq, data FROM snapshots WHERE board_id = ?", (board_id,)
            ).fetchone()
            snapshot = json.loads(snap[1]) if snap else {}
            snapshot_seq = snap[0] if snap else 0
            objects = snapshot.get("objects", [])
            settings = snapshot.get("settings", {})  # absent in snapshots from before M8
            ops = [
                (event, json.loads(data))
                for event, data in conn.execute(
                    "SELECT type, data FROM ops WHERE board_id = ? AND seq > ? ORDER BY seq",
                    (board_id, snapshot_seq),
                )
            ]
        if ops:
            last_seq = max(last_seq, ops[-1][1]["seq"])
        return StoredBoard(
            board_id, max(last_seq, snapshot_seq), snapshot_seq, objects, ops, settings
        )

    def list_boards(self, limit: int = 20) -> list[BoardInfo]:
        with self._reader() as conn:
            rows = conn.execute(
                "SELECT id, updated_at FROM boards ORDER BY updated_at DESC LIMIT ?", (limit,)
            ).fetchall()
        return [BoardInfo(id=r[0], updated_at=r[1]) for r in rows]

    def load_clear_backup(self, board_id: str) -> tuple[int, list[Payload]] | None:
        with self._reader() as conn:
            row = conn.execute(
                "SELECT seq, data FROM snapshots_backup WHERE board_id = ?", (board_id,)
            ).fetchone()
        return (row[0], json.loads(row[1])["objects"]) if row else None

    def delete_clear_backup(self, board_id: str) -> None:
        with self._write_lock:
            conn = self._require_conn()
            with conn:
                conn.execute("DELETE FROM snapshots_backup WHERE board_id = ?", (board_id,))

    # ------------------------------------------------------------ health and maintenance

    def health(self) -> Payload:
        age = self.clock() - self._last_success
        pending = len(self._buffer)
        return {
            "healthy": pending == 0 or age < UNHEALTHY_AFTER_S,
            "pending_ops": pending,
            "last_flush_s_ago": round(age, 1),
        }

    def vacuum(self) -> None:
        with self._write_lock:
            self._require_conn().execute("VACUUM")

    # ------------------------------------------------------------ internals

    def _run(self, on_tick: Callable[[], None] | None) -> None:
        while not self._stop.is_set():
            self._wake.wait(self.flush_interval)
            self._wake.clear()
            if self._stop.is_set():
                break
            self.flush()
            if on_tick is not None:
                try:
                    on_tick()
                except Exception:
                    log.exception("maintenance tick failed")

    def _connect(self) -> sqlite3.Connection:
        # Used by the flusher thread and by close(); _write_lock serializes access.
        # `with conn:` blocks are the transactions.
        conn = sqlite3.connect(self.path, check_same_thread=False)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    def _migrate(self, conn: sqlite3.Connection) -> None:
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        if version > SCHEMA_VERSION:
            raise StorageError(
                f"database {self.path} has schema version {version}, newer than this "
                f"server's {SCHEMA_VERSION}; refusing to start"
            )
        for number, script in enumerate(MIGRATIONS[version:], start=version + 1):
            conn.executescript(f"BEGIN;\n{script}\nPRAGMA user_version = {number};\nCOMMIT;")
            log.info("migrated database to schema version %d", number)

    def _require_conn(self) -> sqlite3.Connection:
        if self._conn is None:
            raise StorageError("storage is closed")
        return self._conn

    @contextmanager
    def _reader(self) -> Iterator[sqlite3.Connection]:
        """A short-lived read connection; WAL lets it run beside the writer."""
        with closing(sqlite3.connect(self.path)) as conn:
            yield conn
