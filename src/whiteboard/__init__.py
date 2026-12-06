"""Shared whiteboard server: app factory and Socket.IO instance (docs/design/01-architecture.md)."""

from __future__ import annotations

import atexit
import mimetypes
import os

from flask import Flask, Request
from flask.sessions import SessionInterface, SessionMixin
from flask_socketio import SocketIO
from werkzeug.routing import MapAdapter
from werkzeug.wrappers import Response

from .board import BoardRegistry
from .config import Config
from .cursors import CursorRelay
from .state import STATE_KEY, AppState, get_state
from .storage import Storage

# Largest Socket.IO message accepted (docs/design/02-protocol.md).
MAX_MESSAGE_BYTES = 64 * 1024

# Single process, in-memory state (docs/adr/0002); threading mode (docs/adr/0001).
socketio = SocketIO()

_URL_ADAPTER_KEY = "whiteboard.url_adapter"

# ES modules (static/vendor/js-yaml.mjs) must be served as JavaScript, whatever the OS knows.
mimetypes.add_type("text/javascript", ".mjs")


class _NoSessions(SessionInterface):
    """The app keeps no Flask sessions (no auth, docs/design/01-architecture.md).

    Flask-SocketIO pushes a request context for every event, and the default cookie
    session interface would verify the signed cookie each time.
    """

    def open_session(self, app: Flask, request: Request) -> SessionMixin | None:
        return None  # Flask substitutes an empty, read-only NullSession

    def save_session(self, app: Flask, session: SessionMixin, response: Response) -> None:
        pass


class WhiteboardFlask(Flask):
    session_interface = _NoSessions()

    def create_url_adapter(self, request: Request | None) -> MapAdapter | None:
        """Bind the URL map once per Socket.IO connection instead of once per event.

        Flask-SocketIO reuses the connection's WSGI environ for every event; for plain
        HTTP requests the environ is new each time, so this changes nothing there.
        """
        if request is None:
            return super().create_url_adapter(request)
        environ = request.environ
        adapter = environ.get(_URL_ADAPTER_KEY)
        if adapter is None:
            adapter = super().create_url_adapter(request)
            environ[_URL_ADAPTER_KEY] = adapter
        return adapter


def create_app(config: Config | None = None, *, storage: Storage | None = None) -> Flask:
    """Build the app. Without ``config``, settings come from the process environment.

    Opens the database (failing fast if it can't) and starts the flusher thread. Call
    ``shutdown(app)`` to flush and close; it also runs at interpreter exit.
    """
    config = config or Config.from_env(os.environ)
    storage = storage or Storage(config.db_path)
    storage.open()
    registry = BoardRegistry(storage)
    storage.start(on_tick=registry.maintain)

    app = WhiteboardFlask(__name__)
    app.config["SECRET_KEY"] = config.secret_key
    app.config["WHITEBOARD"] = config
    cursors = CursorRelay(_broadcast_cursors)
    cursors.start()
    app.extensions[STATE_KEY] = AppState(
        config=config, storage=storage, registry=registry, cursors=cursors
    )
    atexit.register(storage.close)
    atexit.register(cursors.stop)

    from . import events, routes

    app.register_blueprint(routes.bp)
    events.register(socketio)
    socketio.init_app(
        app,
        async_mode="threading",
        max_http_buffer_size=MAX_MESSAGE_BYTES,
        # Run each client's handlers in order, on that client's own thread, so
        # one client's stroke batches are never reordered.
        async_handlers=False,
    )
    return app


def shutdown(app: Flask) -> None:
    """Stop the cursor relay, flush buffered ops and close the database (docs/adr/0004)."""
    state = get_state(app)
    state.cursors.stop()
    state.storage.close()


def _broadcast_cursors(board_id: str, payload: dict[str, object]) -> None:
    from .events import room

    socketio.emit("cursors", payload, to=room(board_id))


def get_config(app: Flask) -> Config:
    config: Config = app.config["WHITEBOARD"]
    return config
