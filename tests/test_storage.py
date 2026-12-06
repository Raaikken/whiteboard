from __future__ import annotations

import sqlite3
import threading

import pytest

from whiteboard import board as b
from whiteboard import protocol as p
from whiteboard import storage as s
from whiteboard.board import Board, BoardRegistry
from whiteboard.storage import Storage, StorageError


def start(points=((0.0, 0.0), (1.0, 1.0))) -> p.StrokeStart:
    return p.StrokeStart(color="#000000", width=2.0, points=tuple(points))


@pytest.fixture
def storage(tmp_path):
    st = Storage(tmp_path / "wb.db", flush_interval=3600)
    st.open()
    yield st
    st.close()


def draw(board: Board, author: str = "a", n: int = 1) -> None:
    for _ in range(n):
        op_id = board.apply(start(), author).ack["op_id"]
        board.apply(p.StrokeAppend(op_id=op_id, points=((2.0, 2.0),)), author)
        board.apply(p.StrokeEnd(op_id=op_id), author)


def reload(storage: Storage, board_id: str = "x") -> Board:
    stored = storage.load_board(board_id)
    assert stored is not None
    return Board.from_stored(stored)


# ---------------------------------------------------------------- schema


def test_schema_is_created_with_wal(storage):
    with sqlite3.connect(storage.path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == s.SCHEMA_VERSION
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"boards", "ops", "snapshots", "snapshots_backup"} <= tables


def test_reopen_does_not_remigrate(storage, tmp_path):
    again = Storage(tmp_path / "wb.db")
    again.open()
    again.close()


def test_newer_schema_refuses_to_start(tmp_path):
    path = tmp_path / "new.db"
    with sqlite3.connect(path) as conn:
        conn.execute(f"PRAGMA user_version = {s.SCHEMA_VERSION + 1}")
    with pytest.raises(StorageError, match="newer"):
        Storage(path).open()


def test_unwritable_path_fails_fast(tmp_path):
    with pytest.raises(StorageError, match="cannot open database"):
        Storage(tmp_path / "missing-dir" / "wb.db").open()


# ---------------------------------------------------------------- write and load


def test_round_trip(storage):
    board = Board("x", sink=storage)
    draw(board, n=2)
    assert storage.load_board("x") is None  # nothing written before a flush
    assert storage.flush() == 6
    loaded = reload(storage)
    assert loaded.snapshot() == board.snapshot()
    assert loaded.seq == 6
    assert loaded.ops_since_snapshot == 6


def test_load_closes_open_strokes(storage):
    board = Board("x", sink=storage)
    board.apply(start(), "a")
    storage.flush()
    assert board.objects[1].open
    assert not reload(storage).objects[1].open


def test_failed_op_is_not_persisted(storage):
    board = Board("x", sink=storage)
    with pytest.raises(b.OpError):
        board.apply(p.StrokeEnd(op_id=5), "a")
    assert storage.flush() == 0


def test_list_boards_most_recent_first(tmp_path):
    clock = iter(range(100, 200)).__next__
    st = Storage(tmp_path / "wb.db", wallclock=lambda: float(clock()))
    st.open()
    for board_id in ("old", "new"):
        draw(Board(board_id, sink=st))
        st.flush()
    assert [info.id for info in st.list_boards()] == ["new", "old"]
    st.close()


# ---------------------------------------------------------------- flush triggers


def test_flush_wakes_on_size_trigger(tmp_path):
    st = Storage(tmp_path / "wb.db", flush_interval=3600, flush_max_ops=3)
    st.open()
    flushed = threading.Event()
    st.start(on_tick=flushed.set)
    draw(Board("x", sink=st))  # 3 ops
    assert flushed.wait(5)
    assert st.load_board("x").last_seq == 3
    st.close()


def test_flush_on_timer(tmp_path):
    st = Storage(tmp_path / "wb.db", flush_interval=0.05)
    st.open()
    ticked = threading.Event()
    st.start(on_tick=ticked.set)
    Board("x", sink=st).apply(start(), "a")
    assert ticked.wait(5)
    assert st.load_board("x") is not None
    st.close()


def test_close_flushes(tmp_path):
    st = Storage(tmp_path / "wb.db", flush_interval=3600)
    st.open()
    st.start()
    draw(Board("x", sink=st))
    st.close()
    again = Storage(tmp_path / "wb.db")
    again.open()
    assert again.load_board("x").last_seq == 3
    again.close()


def test_failing_write_keeps_buffer_and_reports_unhealthy(storage, monkeypatch):
    now = [1000.0]
    storage.clock = lambda: now[0]
    storage.flush()
    board = Board("x", sink=storage)
    draw(board)

    def broken(conn, items):
        raise sqlite3.OperationalError("disk I/O error")

    monkeypatch.setattr(storage, "_write", broken)
    assert storage.flush() == 0
    assert storage.health()["pending_ops"] == 3
    assert storage.health()["healthy"]
    now[0] += s.UNHEALTHY_AFTER_S + 1
    assert not storage.health()["healthy"]

    monkeypatch.undo()
    assert storage.flush() == 3
    assert storage.health() == {"healthy": True, "pending_ops": 0, "last_flush_s_ago": 0.0}
    assert reload(storage).seq == 3


def test_full_buffer_rejects_ops(storage):
    storage.max_buffered = 2
    board = Board("x", sink=storage)
    board.apply(start(), "a")
    board.apply(p.StrokeEnd(op_id=1), "a")
    with pytest.raises(b.OpError) as info:
        board.apply(start(), "a")
    assert info.value.code == p.SERVER_ERROR
    assert board.seq == 2


# ---------------------------------------------------------------- compaction


def test_compaction_writes_snapshot_and_deletes_ops(storage):
    board = Board("x", sink=storage)
    draw(board, n=3)
    storage.flush()
    board.compact(storage)
    with sqlite3.connect(storage.path) as conn:
        assert conn.execute("SELECT count(*) FROM ops").fetchone()[0] == 0
        assert conn.execute("SELECT seq FROM snapshots").fetchone()[0] == 9
    assert board.snapshot_seq == 9
    assert board.ops_since_snapshot == 0

    draw(board)  # ops after the snapshot are replayed on load
    storage.flush()
    loaded = reload(storage)
    assert loaded.snapshot() == board.snapshot()
    assert loaded.snapshot_seq == 9
    assert loaded.ops_since_snapshot == 3


def test_compaction_trigger(storage, monkeypatch):
    monkeypatch.setattr(b, "COMPACT_AFTER_OPS", 4)
    board = Board("x", sink=storage)
    draw(board)
    assert not board.needs_compaction
    draw(board)
    assert board.needs_compaction


def test_ops_buffered_before_compaction_are_ignored_on_load(storage):
    board = Board("x", sink=storage)
    draw(board)
    board.compact(storage)  # snapshot at seq 3 while the 3 ops are still buffered
    storage.flush()  # stale ops land in the table, below the snapshot
    loaded = reload(storage)
    assert loaded.snapshot() == board.snapshot()
    assert loaded.ops_since_snapshot == 0


# ---------------------------------------------------------------- registry


def test_registry_loads_from_storage(storage):
    first = BoardRegistry(storage)
    draw(first.acquire("x", "sid"))
    storage.flush()
    second = BoardRegistry(storage)
    board = second.acquire("x", "sid2")
    assert board.seq == 3
    assert len(board.objects) == 1
    board.apply(start(), "z")
    assert board.seq == 4  # seq continues after a reload


def test_registry_evicts_idle_boards(storage):
    now = [0.0]
    registry = BoardRegistry(storage, clock=lambda: now[0], idle_evict_s=10)
    board = registry.acquire("x", "sid")
    draw(board)
    registry.release(board, "sid")
    registry.maintain()
    assert len(registry) == 1  # not idle long enough
    now[0] = 11
    registry.maintain()
    assert len(registry) == 0
    loaded = registry.acquire("x", "sid")
    assert loaded is not board
    assert loaded.snapshot() == board.snapshot()
    assert loaded.snapshot_seq == 3  # evicted boards are compacted


def test_registry_keeps_boards_with_clients(storage):
    now = [0.0]
    registry = BoardRegistry(storage, clock=lambda: now[0], idle_evict_s=10)
    registry.acquire("x", "sid")
    now[0] = 100
    registry.maintain()
    assert len(registry) == 1


def test_registry_lru_eviction_when_full(storage):
    now = [0.0]
    registry = BoardRegistry(storage, clock=lambda: now[0], max_boards=2)
    for board_id in ("a", "b"):
        now[0] += 1
        registry.release(registry.acquire(board_id, "sid"), "sid")
    now[0] += 1
    registry.acquire("c", "sid")
    assert registry.get("a") is None  # least recently used idle board
    assert registry.get("b") is not None
    registry.acquire("b", "sid2")
    with pytest.raises(b.OpError) as info:
        registry.acquire("d", "sid")
    assert info.value.code == p.BOARD_FULL


def test_registry_maintain_compacts(storage, monkeypatch):
    monkeypatch.setattr(b, "COMPACT_AFTER_OPS", 2)
    registry = BoardRegistry(storage)
    board = registry.acquire("x", "sid")
    draw(board)
    registry.maintain()
    assert board.snapshot_seq == 3


def test_settings_survive_replay_and_compaction(storage):
    board = Board("x", sink=storage)
    board.apply(p.Settings({"asyncapi_version": "1.0.0"}), "a")
    storage.flush()
    assert reload(storage).settings == {"asyncapi_version": "1.0.0"}  # from the op log
    board.compact(storage)
    assert reload(storage).settings == {"asyncapi_version": "1.0.0"}  # from the snapshot
    board.apply(p.Settings({"asyncapi_version": "1.1.0"}), "a")
    storage.flush()
    assert reload(storage).settings == {"asyncapi_version": "1.1.0"}


def test_snapshot_from_before_settings_loads(storage):
    board = Board("x", sink=storage)
    draw(board)
    storage.flush()
    board.compact(storage)
    with sqlite3.connect(storage.path) as conn, conn:
        conn.execute("""UPDATE snapshots SET data = '{"objects":[]}'""")
    assert reload(storage).settings == {"asyncapi_version": ""}


def test_restore_survives_replay_and_compaction(storage):
    board = Board("x", sink=storage)
    board.apply(
        p.Shape(kind="rect", x1=0, y1=0, x2=1, y2=1, color="#000000", width=1.0, fill=None), "a"
    )
    board.apply(p.Text(x=1, y=2, text="hi", size=16, color="#112233"), "a")
    board.apply(p.Erase(op_ids=(1,)), "a")
    board.compact(storage)  # the erase is now in the snapshot, the trash only in memory
    board.apply(p.Restore(op_ids=(1,)), "a")
    storage.flush()
    loaded = reload(storage)
    assert list(loaded.objects) == [1, 2]
    assert loaded.trash == {}


def test_attached_lines_survive_replay_and_compaction(storage):
    rect = p.Shape(kind="rect", x1=0, y1=0, x2=100, y2=100, color="#000000", width=1.0, fill=None)
    board = Board("x", sink=storage)
    board.apply(rect, "a")
    board.apply(p.Shape(**{**rect.__dict__, "x1": 300, "x2": 400}), "a")
    arrow = {**rect.__dict__, "kind": "arrow", "start": {"op_id": 1}, "end": {"op_id": 2}}
    board.apply(p.Shape(**arrow), "a")
    board.apply(p.Update(op_ids=(2,), dx=0, dy=200), "a")
    storage.flush()
    loaded = reload(storage)
    assert loaded.objects[3].to_dict() == board.objects[3].to_dict()
    assert loaded.lines_at == {1: {3}, 2: {3}}
    board.compact(storage)
    assert reload(storage).lines_at == {1: {3}, 2: {3}}


def test_shapes_from_before_attachments_load(storage):
    old = {"op_id": 1, "type": "shape", "author": "a", "kind": "arrow", "x1": 0, "y1": 0,
           "x2": 1, "y2": 1, "color": "#000000", "width": 1.0, "fill": None}  # fmt: skip
    storage.write_snapshot("x", 1, [old])
    shape = reload(storage).objects[1]
    assert (shape.start, shape.end) == (None, None)
