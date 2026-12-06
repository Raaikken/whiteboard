from __future__ import annotations

import pytest

from whiteboard import protocol as p

V = p.PROTOCOL_VERSION


def err(fn, data) -> str:
    with pytest.raises(p.ProtocolError) as info:
        fn(data)
    return info.value.code


# ---------------------------------------------------------------- join


def test_join_valid():
    assert p.parse_join({"v": V, "board_id": "my-board-1", "name": "  Ann "}) == p.Join(
        v=V, board_id="my-board-1", name="Ann"
    )


def test_join_name_optional():
    assert p.parse_join({"v": V, "board_id": "b"}).name == ""


@pytest.mark.parametrize(
    "board_id", ["", "-lead", "UPPER", "under_score", "a" * 65, "sp ace", 5, None]
)
def test_join_bad_board_id(board_id):
    assert err(p.parse_join, {"v": V, "board_id": board_id}) == p.INVALID_PAYLOAD


def test_join_version_mismatch():
    assert err(p.parse_join, {"v": V + 1, "board_id": "b"}) == p.PROTOCOL_VERSION_MISMATCH


@pytest.mark.parametrize("v", [True, "1", 1.0])
def test_join_version_type(v):
    assert err(p.parse_join, {"v": v, "board_id": "b"}) == p.INVALID_PAYLOAD


def test_join_name_too_long():
    assert err(p.parse_join, {"v": V, "board_id": "b", "name": "x" * 33}) == p.TOO_LARGE


@pytest.mark.parametrize(
    "data",
    [None, [], "join", {"board_id": "b"}, {"v": V, "board_id": "b", "extra": 1}],
)
def test_join_shape(data):
    assert err(p.parse_join, data) == p.INVALID_PAYLOAD


# ---------------------------------------------------------------- stroke

START = {"phase": "start", "color": "#AABBCC", "width": 2, "points": [[0, 0], [1.234, -5.678]]}


def test_stroke_start_normalizes():
    op = p.parse_stroke(START)
    assert op == p.StrokeStart(color="#aabbcc", width=2.0, points=((0.0, 0.0), (1.23, -5.68)))


def test_stroke_append_and_end():
    assert p.parse_stroke({"phase": "append", "op_id": 3, "points": [[1, 2]]}) == p.StrokeAppend(
        op_id=3, points=((1.0, 2.0),)
    )
    assert p.parse_stroke({"phase": "end", "op_id": 3}) == p.StrokeEnd(op_id=3)


@pytest.mark.parametrize(
    "change",
    [
        {"phase": "middle"},
        {"color": "red"},
        {"color": "#abc"},
        {"width": 0.1},
        {"width": 500},
        {"width": True},
        {"width": "2"},
        {"width": float("nan")},
        {"points": []},
        {"points": "0,0"},
        {"points": [[0]]},
        {"points": [[0, 0, 0]]},
        {"points": [["0", 0]]},
        {"points": [[True, 0]]},
        {"points": [[float("inf"), 0]]},
        {"points": [[2_000_000, 0]]},
        {"points": [{"x": 0, "y": 0}]},
        {"extra": 1},
    ],
)
def test_stroke_start_invalid(change):
    assert err(p.parse_stroke, {**START, **change}) == p.INVALID_PAYLOAD


def test_stroke_missing_field():
    assert err(p.parse_stroke, {"phase": "start", "color": "#000000"}) == p.INVALID_PAYLOAD


def test_stroke_too_many_points():
    points = [[i, i] for i in range(p.MAX_POINTS_PER_BATCH + 1)]
    assert err(p.parse_stroke, {**START, "points": points}) == p.TOO_LARGE


@pytest.mark.parametrize("op_id", [0, -1, 1.0, "3", True, None])
def test_stroke_bad_op_id(op_id):
    assert err(p.parse_stroke, {"phase": "end", "op_id": op_id}) == p.INVALID_PAYLOAD


# ---------------------------------------------------------------- shape

SHAPE = {"kind": "rect", "x1": 0, "y1": 0, "x2": 10.556, "y2": -5, "color": "#000000", "width": 2}


def test_shape_valid():
    assert p.parse_shape({**SHAPE, "fill": "#FF0000"}) == p.Shape(
        kind="rect", x1=0.0, y1=0.0, x2=10.56, y2=-5.0, color="#000000", width=2.0, fill="#ff0000"
    )
    assert p.parse_shape(SHAPE).fill is None
    assert p.parse_shape({**SHAPE, "fill": None}).fill is None


@pytest.mark.parametrize(
    "change",
    [{"kind": "star"}, {"x1": "0"}, {"y2": float("nan")}, {"fill": "red"}, {"width": 0}, {"z": 1}],
)
def test_shape_invalid(change):
    assert err(p.parse_shape, {**SHAPE, **change}) == p.INVALID_PAYLOAD


# ---------------------------------------------------------------- text

TEXT = {"x": 1, "y": 2, "text": "hello\nworld", "size": 16, "color": "#000000"}


def test_text_valid():
    assert p.parse_text(TEXT) == p.Text(
        x=1.0, y=2.0, text="hello\nworld", size=16.0, color="#000000"
    )


@pytest.mark.parametrize(
    "change", [{"text": ""}, {"text": "   "}, {"text": 5}, {"text": "a\x00b"}, {"size": 2}]
)
def test_text_invalid(change):
    assert err(p.parse_text, {**TEXT, **change}) == p.INVALID_PAYLOAD


def test_text_too_long():
    assert err(p.parse_text, {**TEXT, "text": "x" * (p.MAX_TEXT_LEN + 1)}) == p.TOO_LARGE


# ---------------------------------------------------------------- erase and clear


def test_erase_dedupes_in_order():
    assert p.parse_erase({"op_ids": [3, 1, 3, 2]}) == p.Erase(op_ids=(3, 1, 2))


@pytest.mark.parametrize("op_ids", [[], [0], ["1"], [True], "1", None, [1.5]])
def test_erase_invalid(op_ids):
    assert err(p.parse_erase, {"op_ids": op_ids}) == p.INVALID_PAYLOAD


def test_erase_too_many():
    ids = list(range(1, p.MAX_ERASE_IDS + 2))
    assert err(p.parse_erase, {"op_ids": ids}) == p.TOO_LARGE


def test_clear():
    assert p.parse_clear({}) == p.Clear()
    assert err(p.parse_clear, {"all": True}) == p.INVALID_PAYLOAD


# ---------------------------------------------------------------- update


def test_update_move_and_props():
    op = p.parse_update({"op_ids": [2, 1, 2], "dx": 1.234, "color": "#ABCDEF", "fill": None})
    assert op == p.Update(op_ids=(2, 1), dx=1.23, dy=0.0, props={"color": "#abcdef", "fill": None})


def test_update_text_single_object():
    assert p.parse_update({"op_ids": [3], "text": "new"}).props == {"text": "new"}
    assert err(p.parse_update, {"op_ids": [3, 4], "text": "new"}) == p.INVALID_PAYLOAD


@pytest.mark.parametrize(
    "data",
    [
        {"op_ids": [1]},  # nothing to change
        {"op_ids": [1], "dx": "5"},
        {"op_ids": [1], "dy": float("inf")},
        {"op_ids": [1], "dx": 3_000_000},
        {"op_ids": [1], "width": 0},
        {"op_ids": [1], "size": 1000},
        {"op_ids": [1], "fill": "pink"},
        {"op_ids": [1], "text": ""},
        {"op_ids": [1], "kind": "star"},
        {"op_ids": [], "dx": 1},
    ],
)
def test_update_invalid(data):
    assert err(p.parse_update, data) == p.INVALID_PAYLOAD


def test_update_too_many_ids():
    ids = list(range(1, p.MAX_UPDATE_IDS + 2))
    assert err(p.parse_update, {"op_ids": ids, "dx": 1}) == p.TOO_LARGE


def test_cursor():
    assert p.parse_cursor({"x": 1.005, "y": 2}) == p.Cursor(x=1.0, y=2.0)
    assert err(p.parse_cursor, {"x": 1}) == p.INVALID_PAYLOAD


# ---------------------------------------------------------------- M6: diagram shapes and labels

SHAPE_BASE = {"x1": 0, "y1": 0, "x2": 10, "y2": 5, "color": "#000000", "width": 1}


@pytest.mark.parametrize("kind", sorted(p.SHAPE_KINDS))
def test_shape_kinds(kind):
    assert p.parse_shape({**SHAPE_BASE, "kind": kind}).kind == kind


def test_shape_label_defaults_and_normalization():
    shape = p.parse_shape({**SHAPE_BASE, "kind": "diamond"})
    assert (shape.label, shape.label_size) == ("", 16.0)
    labeled = p.parse_shape(
        {**SHAPE_BASE, "kind": "rect", "label": "Broker\nmain", "label_size": 24}
    )
    assert (labeled.label, labeled.label_size) == ("Broker\nmain", 24.0)
    # Whitespace-only means "no label".
    assert p.parse_shape({**SHAPE_BASE, "kind": "rect", "label": " \n "}).label == ""


@pytest.mark.parametrize(
    ("extra", "code"),
    [
        ({"kind": "star"}, p.INVALID_PAYLOAD),
        ({"kind": ["rect"]}, p.INVALID_PAYLOAD),  # unhashable: must not raise TypeError
        ({"kind": "rect", "label": 5}, p.INVALID_PAYLOAD),
        ({"kind": "rect", "label": "a\x00b"}, p.INVALID_PAYLOAD),
        ({"kind": "rect", "label": "x" * (p.MAX_LABEL_LEN + 1)}, p.TOO_LARGE),
        ({"kind": "rect", "label_size": 2}, p.INVALID_PAYLOAD),
        ({"kind": "rect", "label_size": True}, p.INVALID_PAYLOAD),
    ],
)
def test_shape_label_invalid(extra, code):
    assert err(p.parse_shape, {**SHAPE_BASE, **extra}) == code


def test_update_label_kind_and_geometry():
    assert p.parse_update({"op_ids": [1], "label": "Hub"}).props == {"label": "Hub"}
    assert p.parse_update({"op_ids": [1], "label": ""}).props == {"label": ""}
    assert p.parse_update({"op_ids": [1, 2], "label_size": 20}).props == {"label_size": 20.0}
    assert p.parse_update({"op_ids": [1, 2], "kind": "cloud"}).props == {"kind": "cloud"}
    op = p.parse_update({"op_ids": [1], "x1": 1.234, "y1": 2, "x2": 3, "y2": 4})
    assert op.props == {"x1": 1.23, "y1": 2.0, "x2": 3.0, "y2": 4.0}


@pytest.mark.parametrize(
    "data",
    [
        {"op_ids": [1, 2], "label": "a"},  # whole-text property: one object only
        {"op_ids": [1, 2], "x1": 0, "y1": 0, "x2": 1, "y2": 1},
        {"op_ids": [1], "x1": 0, "y1": 0},  # all four together
        {"op_ids": [1], "x1": 0, "y1": 0, "x2": 1, "y2": 1, "dx": 1},  # not with a move
        {"op_ids": [1], "x1": 0, "y1": 0, "x2": 1, "y2": 2_000_000},
        {"op_ids": [1], "kind": None},
        {"op_ids": [1], "label": "x" * (p.MAX_LABEL_LEN + 1)},
    ],
)
def test_update_m6_invalid(data):
    with pytest.raises(p.ProtocolError):
        p.parse_update(data)


# ---------------------------------------------------------------- M7: MQTT message cards

CARD = {
    "x": 10, "y": 20, "topic": "sensors/kitchen/temp", "sender": "Sensor A",
    "receiver": "Broker, Dashboard", "color": "#1971c2",
}  # fmt: skip


def test_mqtt_defaults_and_normalization():
    card = p.parse_mqtt({**CARD, "sender": "  Sensor A  ", "color": "#1971C2"})
    assert card == p.Mqtt(
        x=10.0, y=20.0, w=320.0, topic="sensors/kitchen/temp", qos=0, retain=False,
        sender="Sensor A", receiver="Broker, Dashboard", rate="", payload="", notes="",
        color="#1971c2",
    )  # fmt: skip
    full = p.parse_mqtt(
        {**CARD, "w": 400, "qos": 2, "retain": True, "rate": "every 10 s",
         "payload": '{\n  "t": int16\n}', "notes": "Sent after each sample."}
    )  # fmt: skip
    assert (full.qos, full.retain, full.w, full.payload) == (2, True, 400.0, '{\n  "t": int16\n}')


@pytest.mark.parametrize(
    "topic",
    ["a", "a/b/c", "a//b", "/leading", "trailing/", "sensors/+/temp", "+", "#", "sensors/#",
     "+/+/#", "$SYS/broker/load", "with space/ok", "ünïcode/τ"],
)  # fmt: skip
def test_valid_topics(topic):
    assert p.parse_topic(topic) == topic


@pytest.mark.parametrize(
    ("topic", "code"),
    [
        ("", p.INVALID_PAYLOAD),
        ("sensors/t+", p.INVALID_PAYLOAD),
        ("sensors/+t/x", p.INVALID_PAYLOAD),
        ("sensors/#/x", p.INVALID_PAYLOAD),
        ("sensors/t#", p.INVALID_PAYLOAD),
        (" sensors", p.INVALID_PAYLOAD),
        ("sensors ", p.INVALID_PAYLOAD),
        ("a\x00b", p.INVALID_PAYLOAD),
        ("a\nb", p.INVALID_PAYLOAD),
        ("x" * (p.MQTT_TOPIC_MAX + 1), p.TOO_LARGE),
        (5, p.INVALID_PAYLOAD),
    ],
)
def test_invalid_topics(topic, code):
    assert err(p.parse_topic, topic) == code


@pytest.mark.parametrize(
    ("extra", "code"),
    [
        ({"qos": 3}, p.INVALID_PAYLOAD),
        ({"qos": True}, p.INVALID_PAYLOAD),
        ({"qos": 1.0}, p.INVALID_PAYLOAD),
        ({"retain": 1}, p.INVALID_PAYLOAD),
        ({"sender": "   "}, p.INVALID_PAYLOAD),
        ({"receiver": "Broker\nDashboard"}, p.INVALID_PAYLOAD),
        ({"sender": "x" * (p.MQTT_DEVICE_MAX + 1)}, p.TOO_LARGE),
        ({"rate": "every\n10 s"}, p.INVALID_PAYLOAD),
        ({"rate": "x" * (p.MQTT_RATE_MAX + 1)}, p.TOO_LARGE),
        ({"payload": "x" * (p.MQTT_PAYLOAD_MAX + 1)}, p.TOO_LARGE),
        ({"payload": "a\x01b"}, p.INVALID_PAYLOAD),
        ({"notes": "x" * (p.MQTT_NOTES_MAX + 1)}, p.TOO_LARGE),
        ({"w": 100}, p.INVALID_PAYLOAD),
        ({"topic": "a/#/b"}, p.INVALID_PAYLOAD),
        ({"extra": 1}, p.INVALID_PAYLOAD),
    ],
)
def test_mqtt_invalid(extra, code):
    assert err(p.parse_mqtt, {**CARD, **extra}) == code


def test_mqtt_missing_required_field():
    data = {k: v for k, v in CARD.items() if k != "receiver"}
    assert err(p.parse_mqtt, data) == p.INVALID_PAYLOAD


def test_mqtt_payload_may_hold_newlines_tabs_and_the_max():
    head = '{\n\t"t": int16\n}'
    payload = head + " " * (p.MQTT_PAYLOAD_MAX - len(head))
    assert len(p.parse_mqtt({**CARD, "payload": payload}).payload) == p.MQTT_PAYLOAD_MAX


def test_update_card_props():
    assert p.parse_update({"op_ids": [1, 2], "qos": 1, "retain": True, "w": 500}).props == {
        "qos": 1, "retain": True, "w": 500.0,
    }  # fmt: skip
    assert p.parse_update({"op_ids": [1], "topic": "a/+", "payload": ""}).props == {
        "topic": "a/+", "payload": "",
    }  # fmt: skip


@pytest.mark.parametrize("field", ["topic", "sender", "receiver", "rate", "payload", "notes"])
def test_update_card_text_fields_need_one_target(field):
    value = "a/b" if field == "topic" else "x"
    assert err(p.parse_update, {"op_ids": [1, 2], field: value}) == p.INVALID_PAYLOAD


# ---------------------------------------------------------------- M8: board settings


def test_settings_trims_and_allows_unset():
    assert p.parse_settings({"asyncapi_version": " 1.2.0 "}).props == {"asyncapi_version": "1.2.0"}
    assert p.parse_settings({"asyncapi_version": ""}).props == {"asyncapi_version": ""}


@pytest.mark.parametrize(
    ("data", "code"),
    [
        ({}, p.INVALID_PAYLOAD),
        ({"theme": "dark"}, p.INVALID_PAYLOAD),
        ({"asyncapi_version": 1}, p.INVALID_PAYLOAD),
        ({"asyncapi_version": "1\n2"}, p.INVALID_PAYLOAD),
        ({"asyncapi_version": "x" * 33}, p.TOO_LARGE),
        ([], p.INVALID_PAYLOAD),
    ],
)
def test_settings_invalid(data, code):
    with pytest.raises(p.ProtocolError) as info:
        p.parse_settings(data)
    assert info.value.code == code


def test_loadtest_script_speaks_the_current_protocol() -> None:
    """scripts/loadtest.py runs without the package, so it carries its own copy of the constant."""
    import ast
    from pathlib import Path

    script = Path(__file__).parent.parent / "scripts" / "loadtest.py"
    if not script.exists():  # the Docker test image only has src/ and tests/
        pytest.skip("scripts/ is not in this checkout")
    tree = ast.parse(script.read_text())
    values = [
        node.value.value
        for node in tree.body
        if isinstance(node, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "PROTOCOL_VERSION" for t in node.targets)
        and isinstance(node.value, ast.Constant)
    ]
    assert values == [p.PROTOCOL_VERSION]


def test_restore():
    assert p.parse_restore({"op_ids": [3, 1, 3]}) == p.Restore(op_ids=(3, 1))
    assert err(p.parse_restore, {"op_ids": []}) == p.INVALID_PAYLOAD
    assert err(p.parse_restore, {"op_ids": [1], "x": 1}) == p.INVALID_PAYLOAD
    ids = list(range(1, p.MAX_RESTORE_IDS + 2))
    assert err(p.parse_restore, {"op_ids": ids}) == p.TOO_LARGE


# ---------------------------------------------------------------- attached lines (M10)

ARROW = {"kind": "arrow", "x1": 0, "y1": 0, "x2": 100, "y2": 0, "color": "#000000", "width": 2}


def test_shape_anchors():
    shape = p.parse_shape({**ARROW, "start": {"op_id": 1}, "end": {"op_id": 2, "fx": 0.5, "fy": 1}})
    assert shape.start == {"op_id": 1}
    assert shape.end == {"op_id": 2, "fx": 0.5, "fy": 1.0}
    assert p.parse_shape({**ARROW, "start": None}).start is None
    assert p.parse_shape({**ARROW, "end": {"op_id": 2, "fx": 0.12345, "fy": 0}}).end["fx"] == 0.123


@pytest.mark.parametrize(
    "anchor",
    [
        {"op_id": 1, "fx": 0.5},
        {"op_id": 1, "fx": 1.5, "fy": 0},
        {"op_id": 0},
        {"op_id": "1"},
        {"fx": 0, "fy": 0},
        {"op_id": 1, "side": "top"},
        1,
    ],
)
def test_shape_anchor_invalid(anchor):
    assert err(p.parse_shape, {**ARROW, "start": anchor}) == p.INVALID_PAYLOAD


def test_box_kinds_cannot_attach():
    rect = {**ARROW, "kind": "rect"}
    assert err(p.parse_shape, {**rect, "start": {"op_id": 1}}) == p.INVALID_PAYLOAD
    assert p.parse_shape({**rect, "start": None}).start is None


def test_update_anchors_single_target():
    update = p.parse_update({"op_ids": [3], "end": {"op_id": 1}})
    assert update.props == {"end": {"op_id": 1}}
    assert p.parse_update({"op_ids": [3], "start": None}).props == {"start": None}
    assert err(p.parse_update, {"op_ids": [3, 4], "start": None}) == p.INVALID_PAYLOAD
