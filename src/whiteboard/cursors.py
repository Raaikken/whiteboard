"""Cursor relay with server-side coalescing (docs/design/07-cursors-presence.md).

Cursor events are ephemeral: no seq, no board lock, never persisted. Instead of relaying
each one to every other client (N×(N-1) messages per update round), the relay keeps the
latest position per author per board and broadcasts one ``cursors`` message per board
every ``TICK_S``. At 20 users moving their pointers that is ~400 messages/s instead of
~7600, which matters on a Pi.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable

log = logging.getLogger(__name__)

TICK_S = 0.05

# board_id, payload → None
Broadcast = Callable[[str, dict[str, object]], None]


class CursorRelay:
    def __init__(self, broadcast: Broadcast, tick_s: float = TICK_S) -> None:
        self._broadcast = broadcast
        self._tick_s = tick_s
        self._lock = threading.Lock()
        self._pending: dict[str, dict[str, tuple[float, float]]] = {}
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def put(self, board_id: str, author: str, x: float, y: float) -> None:
        with self._lock:
            self._pending.setdefault(board_id, {})[author] = (x, y)

    def drop(self, board_id: str, author: str) -> None:
        """Forget a pending position (the author left the board)."""
        with self._lock:
            board = self._pending.get(board_id)
            if board is not None:
                board.pop(author, None)

    def flush(self) -> int:
        """Broadcast the pending positions, one message per board. Returns the board count."""
        with self._lock:
            pending, self._pending = self._pending, {}
        sent = 0
        for board_id, positions in pending.items():
            if not positions:
                continue
            self._broadcast(board_id, {"c": [[a, x, y] for a, (x, y) in positions.items()]})
            sent += 1
        return sent

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="whiteboard-cursors", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2)
            self._thread = None

    def _run(self) -> None:
        while not self._stop.wait(self._tick_s):
            try:
                self.flush()
            except Exception:  # keep relaying; a bad tick only loses cursor positions
                log.exception("cursor relay tick failed")
