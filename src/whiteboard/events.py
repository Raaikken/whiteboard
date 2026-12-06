"""Socket.IO event handlers (docs/design/02-protocol.md, 05-join-and-sync.md).

Handlers stay thin: parse with ``protocol``, apply with ``Board.apply``, then broadcast.
Accepted ops are broadcast to the whole room, sender included, while the board lock is
held. Every client therefore sees one stream in ``seq`` order; the ack only tells the
sender the ``op_id`` of what it created.
"""

from __future__ import annotations

import logging
import secrets
from collections.abc import Callable
from typing import Any

from flask import request
from flask_socketio import SocketIO, disconnect, emit, join_room, leave_room

from . import protocol as p
from .board import Board, OpError
from .state import AppState, Session, TokenBucket, get_state

log = logging.getLogger(__name__)

MAX_CONNECTIONS = 100
OPS_PER_SECOND = 100.0
CURSORS_PER_SECOND = 30.0

Payload = dict[str, Any]

_registered = False


def register(socketio: SocketIO) -> None:
    """Attach the event handlers to ``socketio`` (once per process)."""
    global _registered
    if _registered:
        return
    _registered = True
    socketio.on_event("connect", on_connect)
    socketio.on_event("disconnect", on_disconnect)
    socketio.on_event("join", on_join)
    socketio.on_event("stroke", on_stroke)
    socketio.on_event("shape", on_shape)
    socketio.on_event("text", on_text)
    socketio.on_event("mqtt", on_mqtt)
    socketio.on_event("erase", on_erase)
    socketio.on_event("restore", on_restore)
    socketio.on_event("clear", on_clear)
    socketio.on_event("update", on_update)
    socketio.on_event("settings", on_settings)
    socketio.on_event("cursor", on_cursor)


def room(board_id: str) -> str:
    return f"board:{board_id}"


# ---------------------------------------------------------------- lifecycle


def on_connect(auth: object = None) -> bool:
    state = get_state()
    if len(state.sessions) >= MAX_CONNECTIONS:
        log.warning("refusing connection: %d connections open", MAX_CONNECTIONS)
        return False
    state.sessions.add(
        Session(
            sid=request.sid,
            author=secrets.token_hex(3),
            ops=TokenBucket(OPS_PER_SECOND),
            cursors=TokenBucket(CURSORS_PER_SECOND),
        )
    )
    return True


def on_disconnect(reason: object = None) -> None:
    state = get_state()
    session = state.sessions.pop(request.sid)
    if session is not None:
        _leave(state, session)


def on_join(data: object) -> Payload | None:
    state = get_state()
    session = _session(state)
    if session is None:
        return None
    try:
        join = p.parse_join(data)
    except p.ProtocolError as e:
        result = _fail(e.code, e.message, "join")
        if e.code == p.PROTOCOL_VERSION_MISMATCH:
            disconnect()
        return result

    _leave(state, session)
    session.name = join.name
    try:
        board = state.registry.acquire(join.board_id, session.sid)
    except OpError as e:
        return _fail(e.code, e.message, "join")
    with board.lock:
        join_room(room(board.id))
        session.board = board
        user = board.add_user(session.author, session.name)
        snapshot = board.snapshot()
        snapshot.update(v=p.PROTOCOL_VERSION, you=session.author)
        emit("snapshot", snapshot)
        emit("presence", {"joined": user}, to=room(board.id), include_self=False)
    return None


def _leave(state: AppState, session: Session) -> None:
    board = session.board
    if board is None:
        return
    with board.lock:
        for applied in board.autoclose(session.author):
            emit(applied.event, applied.payload, to=room(board.id))
        board.remove_user(session.author)
        state.cursors.drop(board.id, session.author)
        leave_room(room(board.id), sid=session.sid)
        emit("presence", {"left": session.author}, to=room(board.id))
    state.registry.release(board, session.sid)
    session.board = None


# ---------------------------------------------------------------- ops


def on_stroke(data: object) -> Payload:
    return _handle_op("stroke", data, p.parse_stroke)


def on_shape(data: object) -> Payload:
    return _handle_op("shape", data, p.parse_shape)


def on_text(data: object) -> Payload:
    return _handle_op("text", data, p.parse_text)


def on_mqtt(data: object) -> Payload:
    return _handle_op("mqtt", data, p.parse_mqtt)


def on_erase(data: object) -> Payload:
    return _handle_op("erase", data, p.parse_erase)


def on_restore(data: object) -> Payload:
    return _handle_op("restore", data, p.parse_restore)


def on_update(data: object) -> Payload:
    return _handle_op("update", data, p.parse_update)


def on_settings(data: object) -> Payload:
    return _handle_op("settings", data, p.parse_settings)


def on_cursor(data: object) -> None:
    """Queue a cursor position for the next coalesced ``cursors`` broadcast.

    Ephemeral: no seq, no board lock, never persisted; excess and malformed ones are dropped.
    """
    state = get_state()
    session = _session(state)
    if session is None or session.board is None or not session.cursors.take():
        return
    try:
        cursor = p.parse_cursor(data)
    except p.ProtocolError:
        return
    state.cursors.put(session.board.id, session.author, cursor.x, cursor.y)


def on_clear(data: object = None) -> Payload:
    return _handle_op("clear", {} if data is None else data, p.parse_clear)


def _handle_op(event: str, data: object, parse: Callable[[object], p.Op]) -> Payload:
    state = get_state()
    session = _session(state)
    if session is None or session.board is None:
        return _fail(p.NOT_JOINED, "join a board first", event)
    if not session.ops.take():
        return _fail(p.RATE_LIMITED, "too many ops; slow down", event)
    try:
        op = parse(data)
    except p.ProtocolError as e:
        return _fail(e.code, e.message, event)

    board: Board = session.board
    with board.lock:
        try:
            applied = board.apply(op, session.author)
        except OpError as e:
            return _fail(e.code, e.message, event)
        if applied is None:
            return {"seq": None}
        emit(applied.event, applied.payload, to=room(board.id))
        return applied.ack


# ---------------------------------------------------------------- helpers


def _session(state: AppState) -> Session | None:
    return state.sessions.get(request.sid)


def _fail(code: str, message: str, event: str) -> Payload:
    emit("error", {"code": code, "message": message, "event": event})
    return {"error": code, "message": message}
