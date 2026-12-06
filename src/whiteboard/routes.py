"""HTTP routes (docs/design/01-architecture.md)."""

from __future__ import annotations

import json
import secrets
from datetime import UTC, datetime

from flask import Blueprint, abort, redirect, render_template, url_for
from werkzeug.wrappers import Response

from . import protocol
from .board import Board
from .state import get_state

RECENT_BOARDS = 20

bp = Blueprint("main", __name__)

_ADJECTIVES = [
    "amber",
    "azure",
    "bold",
    "brave",
    "calm",
    "clever",
    "cosmic",
    "crisp",
    "eager",
    "gentle",
    "golden",
    "happy",
    "lively",
    "lucky",
    "mellow",
    "quiet",
    "rapid",
    "silver",
    "sunny",
    "swift",
]
_NOUNS = [
    "badger",
    "comet",
    "falcon",
    "fern",
    "harbor",
    "island",
    "lantern",
    "maple",
    "meadow",
    "otter",
    "panda",
    "pebble",
    "river",
    "robin",
    "rocket",
    "summit",
    "tiger",
    "tulip",
    "violet",
    "willow",
]


def new_board_id() -> str:
    """A friendly random id such as ``swift-otter-42``."""
    return f"{secrets.choice(_ADJECTIVES)}-{secrets.choice(_NOUNS)}-{secrets.randbelow(90) + 10}"


@bp.get("/")
def index() -> str:
    return render_template("index.html", boards=get_state().storage.list_boards(RECENT_BOARDS))


@bp.get("/new")
def new_board() -> Response:
    return redirect(url_for("main.board", board_id=new_board_id()))


@bp.get("/b/<board_id>")
def board(board_id: str) -> str:
    if not protocol.is_valid_board_id(board_id):
        abort(404)
    return render_template(
        "board.html", board_id=board_id, protocol_version=protocol.PROTOCOL_VERSION
    )


@bp.get("/b/<board_id>/export.json")
def export_json(board_id: str) -> Response:
    """The board's objects as JSON (docs/design/09-export.md).

    A board in memory is read under its lock; otherwise it is loaded from the database
    without registering it, so exports don't keep boards resident.
    """
    if not protocol.is_valid_board_id(board_id):
        abort(404)
    state = get_state()
    board = state.registry.get(board_id)
    if board is None:
        stored = state.storage.load_board(board_id)
        if stored is None:
            abort(404)
        board = Board.from_stored(stored)
    snapshot = board.snapshot()
    body = {
        "v": protocol.PROTOCOL_VERSION,
        "board_id": board_id,
        "seq": snapshot["seq"],
        "exported_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "objects": snapshot["objects"],
        "settings": snapshot["settings"],
    }
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    return Response(
        json.dumps(body, separators=(",", ":")),
        mimetype="application/json",
        headers={"Content-Disposition": f'attachment; filename="board-{board_id}-{stamp}.json"'},
    )


@bp.get("/healthz")
def healthz() -> tuple[dict[str, object], int]:
    health = get_state().storage.health()
    healthy = health.pop("healthy")
    return {"status": "ok" if healthy else "degraded", **health}, 200 if healthy else 503
