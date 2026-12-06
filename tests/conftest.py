from __future__ import annotations

from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from flask import Flask
from flask.testing import FlaskClient
from flask_socketio import SocketIOTestClient

from whiteboard import create_app, shutdown, socketio
from whiteboard import protocol as p
from whiteboard.config import Config
from whiteboard.state import get_state

BOARD = "test-board"


@pytest.fixture
def config(tmp_path: Path) -> Config:
    """Config built from an explicit env, so tests never depend on the process env."""
    return Config.from_env({"WHITEBOARD_DB": str(tmp_path / "test.db"), "SECRET_KEY": "test"})


@pytest.fixture
def app(config: Config) -> Iterator[Flask]:
    app = create_app(config)
    app.config["TESTING"] = True
    # Cursor tests flush the relay themselves, so they don't race its ticker thread.
    get_state(app).cursors.stop()
    yield app
    shutdown(app)


@pytest.fixture
def http(app: Flask) -> FlaskClient:
    return app.test_client()


@pytest.fixture
def make_client(app: Flask) -> Iterator[Callable[[], SocketIOTestClient]]:
    clients: list[SocketIOTestClient] = []

    def make() -> SocketIOTestClient:
        client = socketio.test_client(app)
        clients.append(client)
        return client

    yield make
    for client in clients:
        if client.is_connected():
            client.disconnect()


@pytest.fixture
def sio_client(make_client: Callable[[], SocketIOTestClient]) -> SocketIOTestClient:
    return make_client()


def join(client: SocketIOTestClient, board_id: str = BOARD, **extra: Any) -> dict[str, Any]:
    """Join a board and return the snapshot."""
    client.emit("join", {"v": p.PROTOCOL_VERSION, "board_id": board_id, **extra})
    snapshots = received(client, "snapshot")
    assert snapshots, f"no snapshot; got {client.get_received()}"
    return snapshots[-1]


def received(client: SocketIOTestClient, name: str) -> list[dict[str, Any]]:
    """Drain the client's inbox and return the payloads of events called ``name``."""
    return [m["args"][0] for m in client.get_received() if m["name"] == name]


@pytest.fixture
def client_a(make_client: Callable[[], SocketIOTestClient]) -> SocketIOTestClient:
    client = make_client()
    join(client)
    return client


@pytest.fixture
def client_b(make_client: Callable[[], SocketIOTestClient], client_a) -> SocketIOTestClient:
    client = make_client()
    join(client)
    client_a.get_received()  # drop anything B's join caused
    return client
