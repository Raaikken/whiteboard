"""Per-app server state shared by routes and Socket.IO handlers."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field

from flask import Flask, current_app

from .board import Board, BoardRegistry
from .config import Config
from .cursors import CursorRelay
from .storage import Storage

STATE_KEY = "whiteboard"


class TokenBucket:
    """Simple rate limiter: ``rate`` tokens per second, bursts up to ``rate``."""

    def __init__(self, rate: float, clock: Callable[[], float] = time.monotonic) -> None:
        self.rate = rate
        self.tokens = rate
        self.clock = clock
        self.updated = clock()

    def take(self) -> bool:
        now = self.clock()
        self.tokens = min(self.rate, self.tokens + (now - self.updated) * self.rate)
        self.updated = now
        if self.tokens >= 1:
            self.tokens -= 1
            return True
        return False


@dataclass
class Session:
    """One Socket.IO connection."""

    sid: str
    author: str
    ops: TokenBucket
    cursors: TokenBucket
    name: str = ""
    board: Board | None = None


@dataclass
class SessionStore:
    _sessions: dict[str, Session] = field(default_factory=dict)
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def add(self, session: Session) -> None:
        with self._lock:
            self._sessions[session.sid] = session

    def get(self, sid: str) -> Session | None:
        with self._lock:
            return self._sessions.get(sid)

    def pop(self, sid: str) -> Session | None:
        with self._lock:
            return self._sessions.pop(sid, None)

    def __len__(self) -> int:
        with self._lock:
            return len(self._sessions)


@dataclass
class AppState:
    config: Config
    storage: Storage
    registry: BoardRegistry
    cursors: CursorRelay
    sessions: SessionStore = field(default_factory=SessionStore)


def get_state(app: Flask | None = None) -> AppState:
    state: AppState = (app or current_app).extensions[STATE_KEY]
    return state
