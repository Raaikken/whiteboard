from __future__ import annotations

import threading

import pytest

from whiteboard import board as b
from whiteboard import protocol as p
from whiteboard.board import Board, OpError


def start(points=((0.0, 0.0),), color="#000000", width=2.0) -> p.StrokeStart:
    return p.StrokeStart(color=color, width=width, points=tuple(points))


def append(op_id: int, points=((1.0, 1.0),)) -> p.StrokeAppend:
    return p.StrokeAppend(op_id=op_id, points=tuple(points))


def code(fn, *args) -> str:
    with pytest.raises(OpError) as info:
        fn(*args)
    return info.value.code


@pytest.fixture
def board() -> Board:
    return Board("b")


# ---------------------------------------------------------------- strokes


def test_stroke_lifecycle(board):
    started = board.apply(start(), "alice")
    assert started.ack == {"op_id": 1, "seq": 1}
    assert started.payload == {
        "phase": "start",
        "color": "#000000",
        "width": 2.0,
        "points": [[0.0, 0.0]],
        "seq": 1,
        "author": "alice",
        "op_id": 1,
    }
    appended = board.apply(append(1, [(1.5, 2.25), (3.0, 4.0)]), "alice")
    assert appended.ack == {"seq": 2}
    assert appended.payload["op_id"] == 1
    ended = board.apply(p.StrokeEnd(op_id=1), "alice")
    assert ended.ack == {"seq": 3}

    [obj] = board.snapshot()["objects"]
    assert obj == {
        "op_id": 1,
        "type": "stroke",
        "author": "alice",
        "color": "#000000",
        "width": 2.0,
        "points": [[0.0, 0.0], [1.5, 2.25], [3.0, 4.0]],
        "open": False,
    }
    assert board.point_count == 3


def test_seq_is_monotonic_and_op_id_is_creating_seq(board):
    first = board.apply(start(), "a")
    board.apply(append(1), "a")
    second = board.apply(start(), "b")
    assert first.ack["op_id"] == 1
    assert second.ack == {"op_id": 3, "seq": 3}


def test_append_unknown(board):
    assert code(board.apply, append(42), "a") == p.UNKNOWN_OBJECT


def test_append_not_owner(board):
    board.apply(start(), "a")
    assert code(board.apply, append(1), "b") == p.NOT_OWNER


def test_append_after_end(board):
    board.apply(start(), "a")
    board.apply(p.StrokeEnd(op_id=1), "a")
    assert code(board.apply, append(1), "a") == p.STROKE_CLOSED


def test_end_is_idempotent(board):
    board.apply(start(), "a")
    board.apply(p.StrokeEnd(op_id=1), "a")
    assert board.apply(p.StrokeEnd(op_id=1), "a") is None
    assert board.seq == 2


def test_end_not_owner(board):
    board.apply(start(), "a")
    assert code(board.apply, p.StrokeEnd(op_id=1), "b") == p.NOT_OWNER


def test_failed_op_consumes_no_seq(board):
    with pytest.raises(OpError):
        board.apply(append(9), "a")
    assert board.seq == 0


def test_stroke_point_cap(board, monkeypatch):
    monkeypatch.setattr(p, "MAX_POINTS_PER_STROKE", 3)
    board.apply(start([(0, 0), (1, 1)]), "a")
    assert code(board.apply, append(1, [(2, 2), (3, 3)]), "a") == p.TOO_LARGE


def test_board_object_cap(board, monkeypatch):
    monkeypatch.setattr(b, "MAX_OBJECTS_PER_BOARD", 1)
    board.apply(start(), "a")
    assert code(board.apply, start(), "a") == p.BOARD_FULL


def test_board_point_cap(board, monkeypatch):
    monkeypatch.setattr(b, "MAX_POINTS_PER_BOARD", 3)
    board.apply(start([(0, 0), (1, 1)]), "a")
    assert code(board.apply, append(1, [(2, 2), (3, 3)]), "a") == p.BOARD_FULL
    assert code(board.apply, start([(0, 0), (1, 1)]), "a") == p.BOARD_FULL


def test_autoclose_closes_only_authors_open_strokes(board):
    board.apply(start(), "a")  # 1, open
    board.apply(start(), "b")  # 2, open (other author)
    board.apply(start(), "a")  # 3
    board.apply(p.StrokeEnd(op_id=3), "a")  # 4
    closed = board.autoclose("a")
    assert [c.payload for c in closed] == [{"phase": "end", "op_id": 1, "seq": 5, "author": "a"}]
    assert board.objects[2].open


def test_float32_storage_round_trips_two_decimals(board):
    board.apply(start([(12345.67, -98765.43)]), "a")
    assert board.snapshot()["objects"][0]["points"] == [[12345.67, -98765.43]]


def test_replay_rebuilds_same_state(board):
    log = [board.apply(start([(0, 0)]), "a"), board.apply(append(1, [(1, 1)]), "a")]
    log.append(board.apply(p.StrokeEnd(op_id=1), "a"))
    copy = Board("b")
    for applied in log:
        copy.replay(applied.event, applied.payload)
    assert copy.snapshot() == board.snapshot()
    assert copy.seq == 3


# ---------------------------------------------------------------- concurrency


def test_concurrent_applies_get_unique_contiguous_seqs(board):
    n_threads, per_thread = 8, 50
    barrier = threading.Barrier(n_threads)

    def worker(author: str) -> None:
        barrier.wait()
        for _ in range(per_thread):
            board.apply(start(), author)

    threads = [threading.Thread(target=worker, args=(f"u{i}",)) for i in range(n_threads)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert board.seq == n_threads * per_thread
    assert sorted(board.objects) == list(range(1, n_threads * per_thread + 1))


# ---------------------------------------------------------------- registry


def test_registry_acquire_and_release():
    clock = iter([1.0, 2.0, 3.0, 4.0]).__next__
    registry = b.BoardRegistry(clock=clock)
    board = registry.acquire("x", "sid1")
    assert registry.acquire("x", "sid2") is board
    assert board.clients == {"sid1", "sid2"}
    registry.release(board, "sid1")
    assert board.clients == {"sid2"}
    assert len(registry) == 1


# ---------------------------------------------------------------- shapes, text, erase, clear

SHAPE = p.Shape(kind="rect", x1=0, y1=0, x2=10, y2=5, color="#000000", width=1.0, fill=None)
TEXT = p.Text(x=1, y=2, text="hi", size=16, color="#112233")


def test_shape_and_text_create_objects(board):
    shape = board.apply(SHAPE, "a")
    text = board.apply(TEXT, "b")
    assert shape.ack == {"op_id": 1, "seq": 1}
    assert text.payload == {
        "x": 1,
        "y": 2,
        "text": "hi",
        "size": 16,
        "color": "#112233",
        "seq": 2,
        "author": "b",
        "op_id": 2,
    }
    objects = board.snapshot()["objects"]
    assert objects[0] == {
        "op_id": 1,
        "type": "shape",
        "author": "a",
        "kind": "rect",
        "x1": 0,
        "y1": 0,
        "x2": 10,
        "y2": 5,
        "color": "#000000",
        "width": 1.0,
        "fill": None,
        "label": "",
        "label_size": 16.0,
        "start": None,
        "end": None,
    }
    assert objects[1]["type"] == "text"
    assert board.point_count == 0


def test_shapes_count_against_object_cap(board, monkeypatch):
    monkeypatch.setattr(b, "MAX_OBJECTS_PER_BOARD", 1)
    board.apply(SHAPE, "a")
    assert code(board.apply, TEXT, "a") == p.BOARD_FULL


def test_erase_existing_ignores_unknown(board):
    board.apply(start([(0, 0), (1, 1)]), "a")
    board.apply(SHAPE, "a")
    erased = board.apply(p.Erase(op_ids=(9, 2, 1)), "b")
    assert erased.payload == {"op_ids": [2, 1], "seq": 3, "author": "b"}
    assert erased.ack == {"seq": 3}
    assert board.objects == {}
    assert board.point_count == 0


def test_erase_nothing_is_noop(board):
    board.apply(SHAPE, "a")
    assert board.apply(p.Erase(op_ids=(5,)), "a") is None
    assert board.seq == 1


def test_erase_open_stroke_then_append_fails(board):
    board.apply(start(), "a")
    board.apply(p.Erase(op_ids=(1,)), "b")
    assert code(board.apply, append(1), "a") == p.UNKNOWN_OBJECT


def test_clear_removes_everything_and_keeps_backup(board):
    board.apply(start(), "a")
    board.apply(SHAPE, "a")
    cleared = board.apply(p.Clear(), "b")
    assert cleared.payload == {"seq": 3, "author": "b"}
    assert [o["op_id"] for o in cleared.backup] == [1, 2]
    assert board.objects == {}
    assert board.needs_compaction


def test_clear_empty_board_has_no_backup(board):
    assert board.apply(p.Clear(), "a").backup is None


def test_replay_all_op_types(board):
    log = [
        board.apply(start(), "a"),
        board.apply(SHAPE, "a"),
        board.apply(TEXT, "a"),
        board.apply(p.Erase(op_ids=(2,)), "a"),
    ]
    copy = Board("b")
    for applied in log:
        copy.replay(applied.event, applied.payload)
    assert copy.snapshot() == board.snapshot()
    log.append(board.apply(p.Clear(), "a"))
    copy.replay(log[-1].event, log[-1].payload)
    assert copy.snapshot() == board.snapshot()


# ---------------------------------------------------------------- update


def update(*op_ids, dx=0.0, dy=0.0, **props) -> p.Update:
    return p.Update(op_ids=op_ids, dx=dx, dy=dy, props=props)


def test_update_moves_every_object_type(board):
    board.apply(start([(0, 0), (1.5, 2)]), "a")
    board.apply(p.StrokeEnd(op_id=1), "a")
    board.apply(SHAPE, "a")  # 3
    board.apply(TEXT, "a")  # 4
    moved = board.apply(update(1, 3, 4, dx=10, dy=-2.5), "b")
    assert moved.payload == {"op_ids": [1, 3, 4], "dx": 10, "dy": -2.5, "seq": 5, "author": "b"}
    stroke, shape, text = board.snapshot()["objects"]
    assert stroke["points"] == [[10, -2.5], [11.5, -0.5]]
    assert (shape["x1"], shape["y1"], shape["x2"], shape["y2"]) == (10, -2.5, 20, 2.5)
    assert (text["x"], text["y"]) == (11, -0.5)


def test_update_props_apply_only_where_they_exist(board):
    board.apply(start(), "a")
    board.apply(p.StrokeEnd(op_id=1), "a")
    board.apply(SHAPE, "a")  # 3
    board.apply(TEXT, "a")  # 4
    board.apply(update(1, 3, 4, color="#ff0000", width=9.0, fill="#00ff00", size=40.0), "b")
    stroke, shape, text = board.snapshot()["objects"]
    assert (stroke["color"], stroke["width"]) == ("#ff0000", 9.0)
    assert (shape["color"], shape["width"], shape["fill"]) == ("#ff0000", 9.0, "#00ff00")
    assert (text["color"], text["size"]) == ("#ff0000", 40.0)
    assert "width" not in text and "fill" not in stroke


def test_update_text_content(board):
    board.apply(TEXT, "a")
    board.apply(update(1, text="edited"), "b")
    assert board.objects[1].text == "edited"


def test_update_text_on_non_text_object(board):
    board.apply(SHAPE, "a")
    assert code(board.apply, update(1, text="x"), "a") == p.INVALID_PAYLOAD


def test_update_open_stroke_rejected_whole(board):
    board.apply(SHAPE, "a")  # 1
    board.apply(start(), "a")  # 2, still open
    assert code(board.apply, update(1, 2, dx=5), "b") == p.OBJECT_OPEN
    assert board.objects[1].x1 == 0  # nothing moved
    assert board.seq == 2


def test_update_unknown_ids_ignored_and_noop(board):
    board.apply(SHAPE, "a")
    assert board.apply(update(1, 99, dx=1), "a").payload["op_ids"] == [1]
    assert board.apply(update(99, dx=1), "a") is None
    assert board.seq == 2


def test_update_cannot_leave_the_board(board):
    board.apply(p.Text(x=p.COORD_MAX - 1, y=0, text="edge", size=16, color="#000000"), "a")
    assert code(board.apply, update(1, dx=5), "a") == p.INVALID_PAYLOAD


def test_concurrent_moves_add_up(board):
    board.apply(SHAPE, "a")
    board.apply(update(1, dx=5), "a")
    board.apply(update(1, dx=-2, dy=3), "b")
    shape = board.objects[1]
    assert (shape.x1, shape.y1) == (3, 3)


def test_update_replays(board):
    log = [board.apply(SHAPE, "a"), board.apply(update(1, dx=1.25, color="#ff0000"), "a")]
    copy = Board("b")
    for applied in log:
        copy.replay(applied.event, applied.payload)
    assert copy.snapshot() == board.snapshot()


# ---------------------------------------------------------------- M6: diagram shapes and labels


def shape(kind="rect", **kw) -> p.Shape:
    fields = {"x1": 0, "y1": 0, "x2": 100, "y2": 50, "color": "#000000", "width": 2.0}
    return p.Shape(kind=kind, fill=None, **{**fields, **kw})


def test_labeled_shape_created(board):
    applied = board.apply(shape("cylinder", label="DB", label_size=20.0), "a")
    assert (applied.payload["label"], applied.payload["label_size"]) == ("DB", 20.0)
    [obj] = board.snapshot()["objects"]
    assert (obj["kind"], obj["label"], obj["label_size"]) == ("cylinder", "DB", 20.0)


def test_update_label_and_geometry_together(board):
    board.apply(shape(), "a")
    update = p.Update(op_ids=(1,), props={"label": "Hub", "x1": 0, "y1": 0, "x2": 100, "y2": 80})
    board.apply(update, "b")
    [obj] = board.snapshot()["objects"]
    assert (obj["label"], obj["y2"]) == ("Hub", 80)


def test_label_and_geometry_only_on_shapes(board):
    board.apply(TEXT, "a")
    assert code(board.apply, p.Update(op_ids=(1,), props={"label": "x"}), "a") == p.INVALID_PAYLOAD
    geometry = {"x1": 0, "y1": 0, "x2": 1, "y2": 1}
    assert code(board.apply, p.Update(op_ids=(1,), props=geometry), "a") == p.INVALID_PAYLOAD


def test_update_kind_within_family(board):
    board.apply(shape("rect"), "a")
    board.apply(shape("ellipse"), "a")
    board.apply(TEXT, "a")  # has no kind: ignored
    board.apply(p.Update(op_ids=(1, 2, 3), props={"kind": "diamond"}), "a")
    kinds = [o.get("kind") for o in board.snapshot()["objects"]]
    assert kinds == ["diamond", "diamond", None]


def test_update_kind_across_families_rejected_whole(board):
    board.apply(shape("rect"), "a")
    board.apply(shape("line"), "a")
    update = p.Update(op_ids=(1, 2), props={"kind": "arrow"})
    assert code(board.apply, update, "a") == p.INVALID_PAYLOAD
    assert [o["kind"] for o in board.snapshot()["objects"]] == ["rect", "line"]
    assert board.seq == 2


def test_label_size_applies_to_shapes_only(board):
    board.apply(shape(), "a")
    board.apply(TEXT, "a")
    board.apply(p.Update(op_ids=(1, 2), props={"label_size": 30.0}), "a")
    first, second = board.snapshot()["objects"]
    assert first["label_size"] == 30.0
    assert "label_size" not in second


def test_shape_saved_before_labels_loads_with_defaults():
    old = {
        "op_id": 1, "type": "shape", "author": "a", "kind": "rect",
        "x1": 0, "y1": 0, "x2": 1, "y2": 1, "color": "#000000", "width": 1.0, "fill": None,
    }  # fmt: skip
    obj = b.object_from_dict(old)
    assert (obj.label, obj.label_size) == ("", 16.0)
    # An old op payload (no label fields) replays too.
    board = Board("old")
    payload = {k: v for k, v in old.items() if k != "type"} | {"seq": 1}
    board.replay("shape", payload)
    assert board.snapshot()["objects"][0]["label"] == ""


# ---------------------------------------------------------------- M7: MQTT message cards


def card(**kw) -> p.Mqtt:
    fields = {
        "x": 0.0, "y": 0.0, "w": 320.0, "topic": "a/b", "qos": 0, "retain": False,
        "sender": "Sensor", "receiver": "Broker", "rate": "", "payload": "", "notes": "",
        "color": "#1971c2",
    }  # fmt: skip
    return p.Mqtt(**{**fields, **kw})


def test_card_created_and_snapshotted(board):
    applied = board.apply(card(payload='{"t": int16}'), "a")
    assert applied.event == "mqtt"
    assert applied.ack == {"op_id": 1, "seq": 1}
    [obj] = board.snapshot()["objects"]
    assert obj["type"] == "mqtt"
    assert (obj["topic"], obj["payload"], obj["author"]) == ("a/b", '{"t": int16}', "a")


def test_card_fields_update_independently(board):
    board.apply(card(), "a")
    board.apply(p.Update(op_ids=(1,), props={"payload": '{"v": uint8}'}), "a")
    board.apply(p.Update(op_ids=(1,), props={"qos": 2}), "b")
    [obj] = board.snapshot()["objects"]
    assert (obj["payload"], obj["qos"]) == ('{"v": uint8}', 2)


def test_card_moves_and_resizes(board):
    board.apply(card(x=10, y=20), "a")
    board.apply(p.Update(op_ids=(1,), dx=-5, dy=5, props={"w": 400.0}), "a")
    [obj] = board.snapshot()["objects"]
    assert (obj["x"], obj["y"], obj["w"]) == (5, 25, 400)


def test_card_fields_only_on_cards(board):
    board.apply(TEXT, "a")
    assert code(board.apply, p.Update(op_ids=(1,), props={"topic": "x"}), "a") == p.INVALID_PAYLOAD
    board.apply(card(), "a")
    assert code(board.apply, p.Update(op_ids=(2,), props={"text": "x"}), "a") == p.INVALID_PAYLOAD


def test_qos_applies_only_to_cards_in_a_mixed_selection(board):
    board.apply(card(), "a")
    board.apply(TEXT, "a")
    board.apply(p.Update(op_ids=(1, 2), props={"qos": 1, "color": "#ff0000"}), "a")
    first, second = board.snapshot()["objects"]
    assert (first["qos"], first["color"]) == (1, "#ff0000")
    assert "qos" not in second and second["color"] == "#ff0000"


def test_card_cannot_move_off_the_board(board):
    board.apply(card(x=p.COORD_MAX - 400), "a")
    assert code(board.apply, p.Update(op_ids=(1,), dx=200), "a") == p.INVALID_PAYLOAD


def test_card_survives_replay_and_compaction_round_trip(board):
    board.apply(card(retain=True, notes="n"), "a")
    obj = board.snapshot()["objects"][0]
    restored = b.object_from_dict(obj)
    assert restored.to_dict() == obj


# ---------------------------------------------------------------- M8: board settings


def test_settings_default_and_change(board):
    assert board.snapshot()["settings"] == {"asyncapi_version": ""}
    applied = board.apply(p.Settings({"asyncapi_version": "1.2.0"}), "a")
    assert applied.event == "settings"
    assert applied.payload == {"asyncapi_version": "1.2.0", "seq": 1, "author": "a"}
    assert applied.ack == {"seq": 1}
    assert board.snapshot()["settings"] == {"asyncapi_version": "1.2.0"}


def test_unchanged_settings_are_a_no_op(board):
    board.apply(p.Settings({"asyncapi_version": "1.2.0"}), "a")
    assert board.apply(p.Settings({"asyncapi_version": "1.2.0"}), "a") is None
    assert board.seq == 1


def test_clear_keeps_settings(board):
    board.apply(p.Settings({"asyncapi_version": "2.0.0"}), "a")
    board.apply(p.Clear(), "a")
    assert board.snapshot()["settings"] == {"asyncapi_version": "2.0.0"}


# ---------------------------------------------------------------- trash and restore (M9)


def ids(board: Board) -> list[int]:
    return list(board.objects)


def test_erase_fills_trash_and_restore_keeps_id_and_z_order(board):
    for _ in range(3):
        board.apply(SHAPE, "a")
    board.apply(p.Erase(op_ids=(2,)), "a")
    assert list(board.trash) == [2]
    restored = board.apply(p.Restore(op_ids=(2,)), "b")
    assert restored.ack == {"seq": 5, "op_ids": [2]}
    assert restored.payload["author"] == "b"
    [obj] = restored.payload["objects"]
    assert obj["op_id"] == 2 and obj["type"] == "shape" and obj["author"] == "a"
    assert ids(board) == [1, 2, 3]  # back in the middle, not on top
    assert board.trash == {}


@pytest.mark.parametrize(
    ("erase", "expected"), [((1,), [1, 2, 3]), ((3,), [1, 2, 3]), ((1, 3), [1, 2, 3])]
)
def test_restore_first_last_and_several(board, erase, expected):
    for _ in range(3):
        board.apply(SHAPE, "a")
    board.apply(p.Erase(op_ids=erase), "a")
    board.apply(p.Restore(op_ids=erase), "a")
    assert ids(board) == expected


def test_restore_ignores_ids_on_board_or_unknown(board):
    board.apply(SHAPE, "a")
    board.apply(SHAPE, "a")
    board.apply(p.Erase(op_ids=(2,)), "a")
    restored = board.apply(p.Restore(op_ids=(1, 2, 99)), "a")
    assert restored.ack["op_ids"] == [2]
    # Already back: a no-op without a seq.
    seq = board.seq
    assert board.apply(p.Restore(op_ids=(2,)), "b") is None
    assert board.seq == seq


def test_restore_of_unknown_ids_is_not_restorable(board):
    board.apply(SHAPE, "a")
    assert code(board.apply, p.Restore(op_ids=(42,)), "a") == p.NOT_RESTORABLE


def test_restored_stroke_is_closed_and_counts_points(board):
    board.apply(start([(0, 0), (1, 1)]), "a")
    board.apply(p.Erase(op_ids=(1,)), "b")
    assert board.point_count == 0
    restored = board.apply(p.Restore(op_ids=(1,)), "b")
    assert restored.payload["objects"][0]["open"] is False
    assert board.objects[1].open is False
    assert board.point_count == 2
    assert board.trash_points == 0


def test_trash_caps_evict_oldest(board, monkeypatch):
    monkeypatch.setattr(b, "TRASH_MAX_OBJECTS", 2)
    for _ in range(3):
        board.apply(SHAPE, "a")
    board.apply(p.Erase(op_ids=(1, 2, 3)), "a")
    assert list(board.trash) == [2, 3]
    assert code(board.apply, p.Restore(op_ids=(1,)), "a") == p.NOT_RESTORABLE


def test_trash_point_cap(board, monkeypatch):
    monkeypatch.setattr(b, "TRASH_MAX_POINTS", 3)
    board.apply(start([(0, 0), (1, 1)]), "a")
    board.apply(start([(0, 0), (1, 1)]), "a")
    board.apply(p.Erase(op_ids=(1,)), "a")
    board.apply(p.Erase(op_ids=(2,)), "a")
    assert list(board.trash) == [2] and board.trash_points == 2


def test_clear_empties_trash(board):
    board.apply(SHAPE, "a")
    board.apply(p.Erase(op_ids=(1,)), "a")
    board.apply(p.Clear(), "a")
    assert board.trash == {}
    assert code(board.apply, p.Restore(op_ids=(1,)), "a") == p.NOT_RESTORABLE


def test_restore_respects_object_cap(board, monkeypatch):
    board.apply(SHAPE, "a")
    board.apply(p.Erase(op_ids=(1,)), "a")
    board.apply(SHAPE, "a")
    monkeypatch.setattr(b, "MAX_OBJECTS_PER_BOARD", 1)
    assert code(board.apply, p.Restore(op_ids=(1,)), "a") == p.BOARD_FULL
    assert 1 in board.trash


def test_replay_of_restore_needs_no_trash(board):
    applied = [
        board.apply(SHAPE, "a"),
        board.apply(SHAPE, "a"),
        board.apply(p.Erase(op_ids=(1,)), "a"),
        board.apply(p.Restore(op_ids=(1,)), "a"),
    ]
    fresh = Board("b")
    for a in applied:
        fresh.replay(a.event, a.payload)
    assert ids(fresh) == [1, 2]
    assert fresh.trash == {}  # replay never fills the trash


# ---------------------------------------------------------------- attached lines (M10)


def box(x1, y1, x2, y2, kind="rect") -> p.Shape:
    return p.Shape(kind=kind, x1=x1, y1=y1, x2=x2, y2=y2, color="#000000", width=1.0, fill=None)


def arrow(start=None, end=None, x1=0.0, y1=0.0, x2=1.0, y2=1.0) -> p.Shape:
    return p.Shape(
        kind="arrow", x1=x1, y1=y1, x2=x2, y2=y2, color="#000000", width=1.0, fill=None,
        start=start, end=end,
    )  # fmt: skip


def coords(board: Board, op_id: int) -> tuple[float, float, float, float]:
    o = board.objects[op_id]
    return o.x1, o.y1, o.x2, o.y2


@pytest.fixture
def two_boxes(board) -> Board:
    board.apply(box(0, 0, 100, 100), "a")  # 1, center (50, 50)
    board.apply(box(300, 0, 400, 100), "a")  # 2, center (350, 50)
    return board


def test_floating_ends_meet_the_boxes(two_boxes):
    created = two_boxes.apply(arrow({"op_id": 1}, {"op_id": 2}), "a")
    assert created.payload["start"] == {"op_id": 1}
    assert coords(two_boxes, 3) == (100, 50, 300, 50)
    assert two_boxes.lines_at == {1: {3}, 2: {3}}


def test_fixed_end_and_free_end(two_boxes):
    two_boxes.apply(arrow({"op_id": 1, "fx": 0.5, "fy": 1}, None, x2=50, y2=400), "a")
    assert coords(two_boxes, 3) == (50, 100, 50, 400)
    # A floating end aims at the other end's fixed point; the other end inside the box → center.
    two_boxes.apply(arrow(None, {"op_id": 2}, x1=350, y1=300), "a")
    assert coords(two_boxes, 4) == (350, 300, 350, 100)
    two_boxes.apply(arrow(None, {"op_id": 2}, x1=350, y1=50), "a")
    assert coords(two_boxes, 5)[2:] == (350, 50)


@pytest.mark.parametrize(
    ("start", "end"),
    [({"op_id": 9}, None), ({"op_id": 1}, {"op_id": 1}), (None, {"op_id": 3})],
)
def test_invalid_attachments(two_boxes, start, end):
    two_boxes.apply(arrow(), "a")  # 3: a line can't be a target
    assert code(two_boxes.apply, arrow(start, end), "a") == p.INVALID_PAYLOAD


def test_moving_a_box_moves_its_lines_in_the_same_op(two_boxes):
    two_boxes.apply(arrow({"op_id": 1}, {"op_id": 2}), "a")
    seq = two_boxes.seq
    moved = two_boxes.apply(p.Update(op_ids=(2,), dx=0, dy=200), "b")
    assert two_boxes.seq == seq + 1  # one op
    [entry] = moved.payload["attached"]
    assert entry["op_id"] == 3 and entry["start"] == {"op_id": 1} and entry["end"] == {"op_id": 2}
    # From (50, 50) toward (350, 250): leaves box 1 on its right edge, enters box 2 on its left.
    assert coords(two_boxes, 3) == (100, 83.33, 300, 216.67)
    assert (entry["x1"], entry["y1"], entry["x2"], entry["y2"]) == coords(two_boxes, 3)


def test_resizing_a_box_moves_fixed_ends(two_boxes):
    two_boxes.apply(arrow({"op_id": 1, "fx": 1, "fy": 0.5}, None, x2=200, y2=50), "a")
    two_boxes.apply(p.Update(op_ids=(1,), props={"x1": 0, "y1": 0, "x2": 50, "y2": 200}), "a")
    assert coords(two_boxes, 3)[:2] == (50, 100)


def test_moving_box_and_line_together_keeps_them_attached(two_boxes):
    two_boxes.apply(arrow({"op_id": 1}, {"op_id": 2}), "a")
    moved = two_boxes.apply(p.Update(op_ids=(1, 2, 3), dx=10, dy=10), "a")
    assert "attached" not in moved.payload  # the line moved exactly with its boxes
    line = two_boxes.objects[3]
    assert (line.start, line.end) == ({"op_id": 1}, {"op_id": 2})
    assert coords(two_boxes, 3) == (110, 60, 310, 60)


def test_moving_a_line_alone_detaches_it(two_boxes):
    two_boxes.apply(arrow({"op_id": 1}, {"op_id": 2}), "a")
    moved = two_boxes.apply(p.Update(op_ids=(3, 1), dx=0, dy=300), "a")
    [entry] = moved.payload["attached"]
    assert (entry["start"], entry["end"]) == ({"op_id": 1}, None)  # box 1 moved along
    assert two_boxes.lines_at == {1: {3}}
    assert coords(two_boxes, 3) == (100, 350, 300, 350)


def test_attach_and_detach_by_update(two_boxes):
    two_boxes.apply(arrow(x1=0, y1=300, x2=10, y2=300), "a")
    attached = two_boxes.apply(p.Update(op_ids=(3,), props={"end": {"op_id": 2}}), "a")
    assert coords(two_boxes, 3) == (0, 300, 300, 85.71)  # from (350, 50) toward (0, 300)
    assert attached.payload["attached"][0]["end"] == {"op_id": 2}
    assert code(two_boxes.apply, p.Update(op_ids=(3,), props={"start": {"op_id": 2}}), "a") == (
        p.INVALID_PAYLOAD
    )
    assert code(two_boxes.apply, p.Update(op_ids=(1,), props={"start": None}), "a") == (
        p.INVALID_PAYLOAD
    )
    two_boxes.apply(p.Update(op_ids=(3,), props={"end": None}), "a")
    assert two_boxes.lines_at == {}


def test_geometry_update_keeps_attached_ends_on_their_target(two_boxes):
    two_boxes.apply(arrow({"op_id": 1}, None, x2=50, y2=400), "a")
    two_boxes.apply(p.Update(op_ids=(3,), props={"x1": 5, "y1": 5, "x2": 50, "y2": 500}), "a")
    assert coords(two_boxes, 3) == (50, 100, 50, 500)


def test_erased_target_leaves_a_dangling_end_that_reattaches_on_restore(two_boxes):
    two_boxes.apply(arrow({"op_id": 1}, {"op_id": 2}), "a")
    two_boxes.apply(p.Erase(op_ids=(2,)), "a")
    assert two_boxes.objects[3].end == {"op_id": 2}
    assert coords(two_boxes, 3) == (100, 50, 300, 50)  # stays where it was
    two_boxes.apply(p.Update(op_ids=(1,), dx=0, dy=100), "a")
    assert coords(two_boxes, 3) == (100, 130, 300, 50)  # the dangling end stays put
    restored = two_boxes.apply(p.Restore(op_ids=(2,)), "a")
    [entry] = restored.payload["attached"]
    assert entry["op_id"] == 3
    assert coords(two_boxes, 3) == (100, 133.33, 300, 66.67)


def test_erasing_a_line_drops_it_from_the_index(two_boxes):
    two_boxes.apply(arrow({"op_id": 1}, {"op_id": 2}), "a")
    two_boxes.apply(p.Erase(op_ids=(3,)), "a")
    assert two_boxes.lines_at == {}
    two_boxes.apply(p.Restore(op_ids=(3,)), "a")
    assert two_boxes.lines_at == {1: {3}, 2: {3}}
    two_boxes.apply(p.Clear(), "a")
    assert two_boxes.lines_at == {}


def test_replay_applies_attached_without_recomputing(two_boxes):
    applied = [two_boxes.apply(arrow({"op_id": 1}, {"op_id": 2}), "a")]
    applied.append(two_boxes.apply(p.Update(op_ids=(2,), dx=0, dy=200), "a"))
    fresh = Board("b", objects={k: v.copy() for k, v in two_boxes.objects.items() if k < 3})
    fresh.apply(p.Update(op_ids=(2,), dx=0, dy=-200), "a")  # put box 2 back as it was
    for a in applied:
        fresh.replay(a.event, a.payload)
    assert coords(fresh, 3) == coords(two_boxes, 3)
    assert fresh.lines_at == {1: {3}, 2: {3}}
