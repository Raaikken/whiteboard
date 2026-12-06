from __future__ import annotations

import pytest

from whiteboard import __main__ as cli
from whiteboard import protocol as p
from whiteboard.board import BoardRegistry
from whiteboard.storage import Storage

SHAPE = p.Shape(kind="rect", x1=0, y1=0, x2=10, y2=5, color="#000000", width=1.0, fill=None)


@pytest.fixture
def env(tmp_path, monkeypatch):
    db = tmp_path / "cli.db"
    monkeypatch.setenv("WHITEBOARD_DB", str(db))
    monkeypatch.setenv("SECRET_KEY", "x")
    return db


def test_restore_clear(env):
    storage = Storage(env)
    storage.open()
    board = BoardRegistry(storage).acquire("retro", "sid")
    board.apply(SHAPE, "a")  # 1
    board.apply(SHAPE, "a")  # 2
    board.apply(p.Clear(), "b")  # 3
    board.apply(SHAPE, "c")  # 4, drawn after the clear
    storage.close()

    assert cli.main(["restore-clear", "retro"]) == 0

    storage = Storage(env)
    storage.open()
    restored = BoardRegistry(storage).acquire("retro", "sid")
    # Restored objects go underneath what was drawn after the clear.
    assert list(restored.objects) == [1, 2, 4]
    assert restored.seq == 4
    assert storage.load_clear_backup("retro") is None
    storage.close()

    assert cli.main(["restore-clear", "retro"]) == 1  # only once


def test_restore_clear_unknown_board(env):
    assert cli.main(["restore-clear", "nope"]) == 1


def test_restore_clear_invalid_id(env):
    with pytest.raises(SystemExit):
        cli.main(["restore-clear", "Bad Id"])


def test_vacuum(env):
    assert cli.main(["vacuum"]) == 0


def test_invalid_config_exit_code(env, monkeypatch):
    monkeypatch.setenv("WHITEBOARD_PORT", "nope")
    assert cli.main(["vacuum"]) == 2
