from __future__ import annotations

from importlib import resources

from whiteboard import MAX_MESSAGE_BYTES, socketio


def test_healthz_ok(http):
    response = http.get("/healthz")
    assert response.status_code == 200
    assert response.get_json()["status"] == "ok"


def test_index_renders(http):
    response = http.get("/")
    assert response.status_code == 200
    assert b"Whiteboard" in response.data


def test_socketio_uses_threading_mode(app):
    assert socketio.async_mode == "threading"
    assert socketio.server.eio.max_http_buffer_size == MAX_MESSAGE_BYTES


def test_socketio_client_connects(sio_client):
    assert sio_client.is_connected()


def test_vendored_socketio_client_is_package_data():
    # Fails if pyproject package-data stops including static files.
    js = resources.files("whiteboard") / "static" / "vendor" / "socket.io.min.js"
    assert js.read_text(encoding="utf-8").startswith("/*!\n * Socket.IO v4.")


def test_vendored_socketio_client_is_served(http):
    response = http.get("/static/vendor/socket.io.min.js")
    assert response.status_code == 200
    response.close()
