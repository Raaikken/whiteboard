from __future__ import annotations

from conftest import BOARD, join, received

from whiteboard import protocol as p

START = {"phase": "start", "color": "#112233", "width": 3, "points": [[0, 0], [1, 1]]}


# ---------------------------------------------------------------- join


def test_join_empty_board_snapshot(sio_client):
    snapshot = join(sio_client, name="Ann")
    assert snapshot["v"] == p.PROTOCOL_VERSION
    assert snapshot["board_id"] == BOARD
    assert snapshot["seq"] == 0
    assert snapshot["objects"] == []
    assert len(snapshot["you"]) == 6


def test_op_before_join_is_rejected(sio_client):
    ack = sio_client.emit("stroke", START, callback=True)
    assert ack["error"] == p.NOT_JOINED
    [error] = received(sio_client, "error")
    assert error["code"] == p.NOT_JOINED
    assert error["event"] == "stroke"


def test_join_invalid_payload(sio_client):
    sio_client.emit("join", {"v": p.PROTOCOL_VERSION, "board_id": "Bad Id"})
    [error] = received(sio_client, "error")
    assert error["code"] == p.INVALID_PAYLOAD
    assert sio_client.is_connected()


def test_join_wrong_version_disconnects(sio_client):
    sio_client.emit("join", {"v": 99, "board_id": BOARD})
    assert not sio_client.is_connected()


def test_late_joiner_gets_existing_strokes(client_a, make_client):
    ack = client_a.emit("stroke", START, callback=True)
    client_a.emit("stroke", {"phase": "append", "op_id": ack["op_id"], "points": [[2, 2]]})
    client_a.emit("stroke", {"phase": "end", "op_id": ack["op_id"]})

    late = make_client()
    snapshot = join(late)
    assert snapshot["seq"] == 3
    [stroke] = snapshot["objects"]
    assert stroke["points"] == [[0, 0], [1, 1], [2, 2]]
    assert stroke["open"] is False


# ---------------------------------------------------------------- strokes, two clients


def test_stroke_broadcast_to_room_including_sender(client_a, client_b):
    ack = client_a.emit("stroke", START, callback=True)
    assert ack == {"op_id": 1, "seq": 1}

    [seen_by_b] = received(client_b, "stroke")
    assert seen_by_b["op_id"] == 1
    assert seen_by_b["seq"] == 1
    assert seen_by_b["phase"] == "start"
    assert seen_by_b["color"] == "#112233"
    assert seen_by_b["points"] == [[0, 0], [1, 1]]
    # The sender gets the same ordered stream.
    assert received(client_a, "stroke") == [seen_by_b]


def test_stroke_append_and_end_broadcast(client_a, client_b):
    op_id = client_a.emit("stroke", START, callback=True)["op_id"]
    assert client_a.emit(
        "stroke", {"phase": "append", "op_id": op_id, "points": [[5, 5]]}, callback=True
    ) == {"seq": 2}
    assert client_a.emit("stroke", {"phase": "end", "op_id": op_id}, callback=True) == {"seq": 3}
    phases = [(m["phase"], m["seq"]) for m in received(client_b, "stroke")]
    assert phases == [("start", 1), ("append", 2), ("end", 3)]


def test_other_user_cannot_append(client_a, client_b):
    op_id = client_a.emit("stroke", START, callback=True)["op_id"]
    ack = client_b.emit(
        "stroke", {"phase": "append", "op_id": op_id, "points": [[5, 5]]}, callback=True
    )
    assert ack["error"] == p.NOT_OWNER


def test_invalid_stroke_is_not_broadcast(client_a, client_b):
    ack = client_a.emit("stroke", {**START, "color": "red"}, callback=True)
    assert ack["error"] == p.INVALID_PAYLOAD
    assert received(client_b, "stroke") == []


def test_boards_are_isolated(client_a, make_client):
    other = make_client()
    join(other, "other-board")
    client_a.emit("stroke", START, callback=True)
    assert received(other, "stroke") == []


def test_disconnect_autocloses_open_stroke(client_a, client_b):
    op_id = client_a.emit("stroke", START, callback=True)["op_id"]
    received(client_b, "stroke")
    client_a.disconnect()
    [closed] = received(client_b, "stroke")
    assert closed == {
        "phase": "end",
        "op_id": op_id,
        "seq": 2,
        "author": closed["author"],
    }


def test_rejoin_other_board_autocloses_and_leaves_room(client_a, client_b):
    client_a.emit("stroke", START, callback=True)
    received(client_b, "stroke")
    join(client_a, "elsewhere")
    assert [m["phase"] for m in received(client_b, "stroke")] == ["end"]
    client_b.emit("stroke", START, callback=True)
    assert received(client_a, "stroke") == []


def test_rejoin_same_board_gets_fresh_snapshot(client_a):
    client_a.emit("stroke", START, callback=True)
    snapshot = join(client_a)
    # Rejoining closes the open stroke first, so the snapshot shows it closed.
    assert snapshot["seq"] == 2
    assert snapshot["objects"][0]["open"] is False


def test_rate_limit(client_a, monkeypatch):
    from whiteboard.state import get_state

    session = next(iter(get_state(client_a.app).sessions._sessions.values()))
    session.ops.tokens = 0
    session.ops.rate = 0.0001
    ack = client_a.emit("stroke", START, callback=True)
    assert ack["error"] == p.RATE_LIMITED


def test_payload_size_limit(app):
    from whiteboard import MAX_MESSAGE_BYTES, socketio

    assert socketio.server.eio.max_http_buffer_size == MAX_MESSAGE_BYTES


# ---------------------------------------------------------------- persistence


def test_board_survives_restart(config, make_client):
    from whiteboard import create_app, shutdown, socketio

    first = create_app(config)
    client = socketio.test_client(first)
    join(client)
    op_id = client.emit("stroke", START, callback=True)["op_id"]
    client.emit("stroke", {"phase": "append", "op_id": op_id, "points": [[9, 9]]})
    client.disconnect()  # autoclose (seq 3)
    shutdown(first)

    second = create_app(config)
    try:
        client = socketio.test_client(second)
        snapshot = join(client)
        assert snapshot["seq"] == 3
        [stroke] = snapshot["objects"]
        assert stroke["points"] == [[0, 0], [1, 1], [9, 9]]
        assert stroke["open"] is False
        assert client.emit("stroke", START, callback=True) == {"op_id": 4, "seq": 4}
        client.disconnect()
    finally:
        shutdown(second)


def test_join_rejected_when_server_has_too_many_boards(client_a, make_client):
    from whiteboard.state import get_state

    get_state(client_a.app).registry._max_boards = 1
    other = make_client()
    other.emit("join", {"v": p.PROTOCOL_VERSION, "board_id": "second-board"})
    [error] = received(other, "error")
    assert error["code"] == p.BOARD_FULL


# ---------------------------------------------------------------- shapes, text, erase, clear

SHAPE = {"kind": "ellipse", "x1": 0, "y1": 0, "x2": 50, "y2": 20, "color": "#000000", "width": 2}
TEXT = {"x": 5, "y": 5, "text": "Agenda", "size": 24, "color": "#1971c2"}


def test_shape_broadcast(client_a, client_b):
    ack = client_a.emit("shape", {**SHAPE, "fill": "#ffffff"}, callback=True)
    assert ack == {"op_id": 1, "seq": 1}
    [shape] = received(client_b, "shape")
    assert shape["kind"] == "ellipse"
    assert shape["fill"] == "#ffffff"
    assert shape["op_id"] == 1
    assert received(client_a, "shape") == [shape]


def test_text_broadcast(client_a, client_b):
    ack = client_a.emit("text", TEXT, callback=True)
    [text] = received(client_b, "text")
    assert text["text"] == "Agenda"
    assert text["op_id"] == ack["op_id"]


def test_erase_broadcast_and_noop(client_a, client_b):
    first = client_a.emit("shape", SHAPE, callback=True)["op_id"]
    second = client_a.emit("text", TEXT, callback=True)["op_id"]
    received(client_b, "shape")
    assert client_b.emit("erase", {"op_ids": [first, 999]}, callback=True) == {"seq": 3}
    [erase] = received(client_a, "erase")
    assert erase["op_ids"] == [first]
    # Erasing something already gone changes nothing and broadcasts nothing.
    assert client_b.emit("erase", {"op_ids": [first]}, callback=True) == {"seq": None}
    assert received(client_a, "erase") == []
    snapshot = join(client_a)
    assert [o["op_id"] for o in snapshot["objects"]] == [second]


def test_clear_broadcast(client_a, client_b):
    client_a.emit("shape", SHAPE, callback=True)
    assert client_b.emit("clear", {}, callback=True) == {"seq": 2}
    [clear] = received(client_a, "clear")
    assert clear["seq"] == 2
    assert join(client_a)["objects"] == []


def test_erase_while_drawing_stops_the_stroke(client_a, client_b):
    op_id = client_a.emit("stroke", START, callback=True)["op_id"]
    client_b.emit("erase", {"op_ids": [op_id]}, callback=True)
    ack = client_a.emit(
        "stroke", {"phase": "append", "op_id": op_id, "points": [[3, 3]]}, callback=True
    )
    assert ack["error"] == p.UNKNOWN_OBJECT


def test_restore_two_clients(client_a, client_b):
    first = client_a.emit("shape", SHAPE, callback=True)["op_id"]
    second = client_a.emit("text", TEXT, callback=True)["op_id"]
    client_a.emit("erase", {"op_ids": [first]}, callback=True)
    received(client_b, "erase")
    ack = client_a.emit("restore", {"op_ids": [first]}, callback=True)
    assert ack == {"seq": 4, "op_ids": [first]}
    [restore] = received(client_b, "restore")
    assert restore["seq"] == 4
    [obj] = restore["objects"]
    assert obj["op_id"] == first and obj["type"] == "shape" and obj["kind"] == "ellipse"
    # z-order is op_id order, so the restored shape is below the text again.
    assert [o["op_id"] for o in join(client_b)["objects"]] == [first, second]
    received(client_a, "restore")  # A's own echo
    # A second restore is a no-op; an id that was never erased can't be restored.
    assert client_b.emit("restore", {"op_ids": [first]}, callback=True) == {"seq": None}
    assert received(client_a, "restore") == []
    ack = client_b.emit("restore", {"op_ids": [999]}, callback=True)
    assert ack["error"] == p.NOT_RESTORABLE


def test_restore_invalid_payload(client_a):
    ack = client_a.emit("restore", {"op_ids": "1"}, callback=True)
    assert ack["error"] == p.INVALID_PAYLOAD


def test_attached_line_follows_in_one_broadcast(client_a, client_b):
    box = {**SHAPE, "kind": "rect", "x1": 0, "y1": 0, "x2": 100, "y2": 100}
    first = client_a.emit("shape", box, callback=True)["op_id"]
    second = client_a.emit("shape", {**box, "x1": 300, "x2": 400}, callback=True)["op_id"]
    line = {**SHAPE, "kind": "arrow", "start": {"op_id": first}, "end": {"op_id": second}}
    arrow = client_a.emit("shape", line, callback=True)["op_id"]
    received(client_b, "shape")
    client_a.emit("update", {"op_ids": [second], "dx": 0, "dy": 200}, callback=True)
    [update] = received(client_b, "update")
    assert received(client_b, "shape") == []  # no extra message per line
    [entry] = update["attached"]
    assert entry["op_id"] == arrow and entry["end"] == {"op_id": second}
    [_, _, shape] = join(client_b)["objects"]
    assert [shape[k] for k in ("x1", "y1", "x2", "y2")] == [
        entry["x1"], entry["y1"], entry["x2"], entry["y2"]
    ]  # fmt: skip


def test_attach_to_a_missing_shape_is_invalid(client_a):
    line = {**SHAPE, "kind": "line", "start": {"op_id": 42}}
    assert client_a.emit("shape", line, callback=True)["error"] == p.INVALID_PAYLOAD


# ---------------------------------------------------------------- update


def test_update_broadcast(client_a, client_b):
    op_id = client_a.emit("shape", SHAPE, callback=True)["op_id"]
    received(client_b, "shape")
    ack = client_b.emit(
        "update", {"op_ids": [op_id], "dx": 5, "dy": 6, "color": "#ff0000"}, callback=True
    )
    assert ack == {"seq": 2}
    [update] = received(client_a, "update")
    assert update == {
        "op_ids": [op_id],
        "dx": 5,
        "dy": 6,
        "color": "#ff0000",
        "seq": 2,
        "author": update["author"],
    }
    [shape] = join(client_a)["objects"]
    assert (shape["x1"], shape["y1"], shape["color"]) == (5, 6, "#ff0000")


def test_update_text_edit_by_another_user(client_a, client_b):
    op_id = client_a.emit("text", TEXT, callback=True)["op_id"]
    assert client_b.emit("update", {"op_ids": [op_id], "text": "Minutes"}, callback=True) == {
        "seq": 2
    }
    [update] = received(client_a, "update")
    assert update["text"] == "Minutes"


def test_update_stroke_being_drawn_is_refused(client_a, client_b):
    op_id = client_a.emit("stroke", START, callback=True)["op_id"]
    ack = client_b.emit("update", {"op_ids": [op_id], "dx": 5}, callback=True)
    assert ack["error"] == p.OBJECT_OPEN
    client_a.emit("stroke", {"phase": "end", "op_id": op_id})
    assert client_b.emit("update", {"op_ids": [op_id], "dx": 5}, callback=True)["seq"] == 3


# ---------------------------------------------------------------- presence and cursors


def test_snapshot_lists_users_with_names_and_colors(client_a, make_client):
    other = make_client()
    snapshot = join(other, name="Bea")
    users = {u["author"]: u for u in snapshot["users"]}
    assert len(users) == 2
    me = users[snapshot["you"]]
    assert me["name"] == "Bea"
    assert me["color"].startswith("#")
    assert len({u["color"] for u in users.values()}) == 2  # distinct colors


def test_presence_joined_and_left(client_a, make_client):
    other = make_client()
    join(other, name="Bea")
    [joined] = received(client_a, "presence")
    assert joined["joined"]["name"] == "Bea"
    author = joined["joined"]["author"]
    other.disconnect()
    assert received(client_a, "presence") == [{"left": author}]


def test_joiner_gets_no_presence_for_itself(client_a, make_client):
    other = make_client()
    join(other)
    assert received(other, "presence") == []


def cursors(app, client) -> list[list]:
    """Flush the cursor relay and return the positions ``client`` received."""
    from whiteboard.state import get_state

    get_state(app).cursors.flush()
    return [c for batch in received(client, "cursors") for c in batch["c"]]


def test_cursors_are_coalesced_per_board(app, client_a, client_b):
    users = {u["name"] or u["author"]: u["author"] for u in join(client_a)["users"]}
    a_author = join(client_a)["you"]
    [b_author] = set(users.values()) - {a_author}
    for x in (1, 2, 10.123):
        client_a.emit("cursor", {"x": x, "y": -4})
    client_b.emit("cursor", {"x": 5, "y": 5})
    # One message per board per tick, holding the latest position of each author.
    assert sorted(cursors(app, client_b)) == sorted([[a_author, 10.12, -4], [b_author, 5, 5]])
    assert cursors(app, client_b) == []  # nothing new since


def test_cursors_go_to_the_board_only(app, client_a, make_client):
    other = make_client()
    join(other, "other-board")
    client_a.emit("cursor", {"x": 1, "y": 2})
    assert cursors(app, other) == []


def test_cursor_is_not_persisted_and_has_no_seq(app, client_a, client_b):
    from whiteboard.state import get_state

    client_a.emit("cursor", {"x": 1, "y": 2})
    get_state(app).cursors.flush()
    [batch] = received(client_b, "cursors")
    assert set(batch) == {"c"}
    assert get_state(app).storage.flush() == 0


def test_cursor_before_join_is_dropped_silently(app, sio_client, client_a):
    sio_client.emit("cursor", {"x": 1, "y": 2})
    assert sio_client.get_received() == []
    assert cursors(app, client_a) == []


def test_invalid_cursor_dropped_silently(app, client_a, client_b):
    client_a.emit("cursor", {"x": "nope", "y": 2})
    assert cursors(app, client_b) == []
    assert received(client_a, "error") == []


def test_left_user_cursor_is_dropped(app, client_a, make_client):
    other = make_client()
    join(other)
    other.emit("cursor", {"x": 1, "y": 2})
    other.disconnect()
    assert cursors(app, client_a) == []


def test_cursor_server_cap(app, client_a, client_b, monkeypatch):
    from whiteboard.state import get_state

    # Positions are coalesced, so count what the server accepted into the relay.
    accepted = []
    monkeypatch.setattr(get_state(app).cursors, "put", lambda *args: accepted.append(args))
    for i in range(100):
        client_a.emit("cursor", {"x": i, "y": i})
    assert 25 <= len(accepted) <= 35


def test_labeled_shape_resize_and_kind_change_two_clients(client_a, client_b):
    shape = {**SHAPE, "kind": "roundrect", "label": "Broker"}
    op_id = client_a.emit("shape", shape, callback=True)["op_id"]
    [created] = received(client_b, "shape")
    assert (created["kind"], created["label"], created["label_size"]) == ("roundrect", "Broker", 16)
    geometry = {"x1": 0, "y1": 0, "x2": 200, "y2": 120}
    ack = client_b.emit(
        "update", {"op_ids": [op_id], "label": "Broker\n(main)", **geometry}, callback=True
    )
    assert ack == {"seq": 2}
    [update] = received(client_a, "update")
    assert update["label"] == "Broker\n(main)" and update["y2"] == 120
    assert client_a.emit("update", {"op_ids": [op_id], "kind": "cylinder"}, callback=True) == {
        "seq": 3
    }
    [obj] = join(client_b)["objects"]
    assert (obj["kind"], obj["label"], obj["x2"]) == ("cylinder", "Broker\n(main)", 200)


def test_kind_change_to_other_family_is_refused(client_a, client_b):
    op_id = client_a.emit("shape", SHAPE, callback=True)["op_id"]
    ack = client_b.emit("update", {"op_ids": [op_id], "kind": "arrow"}, callback=True)
    assert ack["error"] == p.INVALID_PAYLOAD


CARD = {
    "x": 10, "y": 20, "topic": "sensors/kitchen/temp", "sender": "Sensor A",
    "receiver": "Broker", "color": "#1971c2", "payload": '{"t": int16}',
}  # fmt: skip


def test_mqtt_card_two_clients(client_a, client_b):
    ack = client_a.emit("mqtt", CARD, callback=True)
    assert ack == {"op_id": 1, "seq": 1}
    [card] = received(client_b, "mqtt")
    assert card["topic"] == "sensors/kitchen/temp" and card["qos"] == 0 and card["w"] == 320


def test_mqtt_concurrent_edits_of_different_fields_both_survive(client_a, client_b):
    op_id = client_a.emit("mqtt", CARD, callback=True)["op_id"]
    assert client_a.emit("update", {"op_ids": [op_id], "payload": '{"t": int32}'}, callback=True)
    assert client_b.emit("update", {"op_ids": [op_id], "qos": 1}, callback=True)
    [obj] = join(client_a)["objects"]
    assert (obj["payload"], obj["qos"]) == ('{"t": int32}', 1)


def test_mqtt_invalid_topic_is_refused(client_a):
    ack = client_a.emit("mqtt", {**CARD, "topic": "a/#/b"}, callback=True)
    assert ack["error"] == p.INVALID_PAYLOAD
    assert "level 2" in ack["message"]


def test_mqtt_card_in_json_export(app, client_a):
    client_a.emit("mqtt", CARD, callback=True)
    with app.test_client() as http:
        objects = http.get(f"/b/{BOARD}/export.json").get_json()["objects"]
    assert [o["type"] for o in objects] == ["mqtt"]


# ---------------------------------------------------------------- M8: board settings


def test_settings_two_clients_and_snapshot(client_a, client_b):
    ack = client_a.emit("settings", {"asyncapi_version": "1.2.0"}, callback=True)
    assert ack == {"seq": 1}
    [op] = received(client_b, "settings")
    assert op["asyncapi_version"] == "1.2.0" and op["seq"] == 1
    assert join(client_a)["settings"] == {"asyncapi_version": "1.2.0"}
    # Sending the same value again changes nothing.
    assert client_b.emit("settings", {"asyncapi_version": "1.2.0"}, callback=True) == {"seq": None}


def test_invalid_settings_are_refused(client_a):
    ack = client_a.emit("settings", {"asyncapi_version": "a\nb"}, callback=True)
    assert ack["error"] == p.INVALID_PAYLOAD


def test_settings_in_json_export(app, client_a):
    client_a.emit("settings", {"asyncapi_version": "3.1.4"}, callback=True)
    with app.test_client() as http:
        body = http.get(f"/b/{BOARD}/export.json").get_json()
    assert body["settings"] == {"asyncapi_version": "3.1.4"}
