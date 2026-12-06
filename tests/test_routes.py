from __future__ import annotations

import re

from conftest import join

from whiteboard import protocol
from whiteboard.routes import new_board_id


def test_new_board_redirects_to_valid_id(http):
    response = http.get("/new")
    assert response.status_code == 302
    board_id = response.headers["Location"].rsplit("/", 1)[-1]
    assert protocol.is_valid_board_id(board_id)


def test_new_board_ids_are_friendly():
    assert re.fullmatch(r"[a-z]+-[a-z]+-\d{2}", new_board_id())


def test_board_page_renders(http):
    response = http.get("/b/team-retro")
    assert response.status_code == 200
    html = response.get_data(as_text=True)
    assert 'data-board-id="team-retro"' in html
    assert f'data-protocol-version="{protocol.PROTOCOL_VERSION}"' in html
    assert "js/main.js" in html


def test_board_page_invalid_id(http):
    assert http.get("/b/Not_Valid").status_code == 404


def test_static_client_modules_are_served(http):
    names = (
        "main",
        "net",
        "state",
        "render",
        "tools",
        "view",
        "ui",
        "payload",
        "asyncapi",
        "asyncapi-ui",
    )
    for name in names:
        response = http.get(f"/static/js/{name}.js")
        assert response.status_code == 200, name
        response.close()


def test_vendored_yaml_module_is_served_as_javascript(http):
    response = http.get("/static/vendor/js-yaml.mjs")
    assert response.status_code == 200
    assert response.mimetype == "text/javascript"
    response.close()


def test_index_lists_recent_boards(app, http):
    from whiteboard.board import Board
    from whiteboard.state import get_state

    storage = get_state(app).storage
    Board("retro", sink=storage).apply(
        protocol.StrokeStart(color="#000000", width=2.0, points=((0.0, 0.0),)), "a"
    )
    storage.flush()
    html = http.get("/").get_data(as_text=True)
    assert 'href="/b/retro"' in html


def test_healthz_reports_flush_state(app, http):
    from whiteboard.state import get_state

    response = http.get("/healthz")
    assert response.status_code == 200
    body = response.get_json()
    assert body["status"] == "ok"
    assert body["pending_ops"] == 0

    storage = get_state(app).storage
    storage.health = lambda: {"healthy": False, "pending_ops": 7, "last_flush_s_ago": 45.0}
    response = http.get("/healthz")
    assert response.status_code == 503
    assert response.get_json() == {"status": "degraded", "pending_ops": 7, "last_flush_s_ago": 45.0}


# ---------------------------------------------------------------- JSON export


SHAPE = {"kind": "rect", "x1": 0, "y1": 0, "x2": 10, "y2": 5, "color": "#000000", "width": 2}


def test_export_loaded_board_matches_snapshot(http, client_a):
    client_a.emit("shape", SHAPE, callback=True)
    response = http.get("/b/test-board/export.json")
    assert response.status_code == 200
    assert response.mimetype == "application/json"
    disposition = response.headers["Content-Disposition"]
    assert disposition.startswith('attachment; filename="board-test-board-')
    body = response.get_json()
    snapshot = join(client_a)
    assert body["v"] == protocol.PROTOCOL_VERSION
    assert (body["board_id"], body["seq"]) == ("test-board", snapshot["seq"])
    assert body["objects"] == snapshot["objects"]
    assert body["exported_at"].endswith("+00:00")


def test_export_unloaded_board_does_not_load_it(app, http):
    from whiteboard.board import Board
    from whiteboard.state import get_state

    state = get_state(app)
    Board("archived", sink=state.storage).apply(protocol.Shape(**SHAPE, fill=None), "a")
    state.storage.flush()
    body = http.get("/b/archived/export.json").get_json()
    assert [o["kind"] for o in body["objects"]] == ["rect"]
    assert body["seq"] == 1
    assert state.registry.get("archived") is None


def test_export_missing_or_invalid_board(http):
    assert http.get("/b/nothing-here/export.json").status_code == 404
    assert http.get("/b/Bad_Id/export.json").status_code == 404
