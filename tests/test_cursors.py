from __future__ import annotations

import threading

from whiteboard.cursors import CursorRelay


def test_flush_sends_latest_position_per_author_per_board():
    sent = []
    relay = CursorRelay(lambda board_id, payload: sent.append((board_id, payload)))
    relay.put("b1", "aa", 1, 1)
    relay.put("b1", "aa", 2, 3)
    relay.put("b1", "bb", 5, 5)
    relay.put("b2", "cc", 0, 0)
    assert relay.flush() == 2
    assert sorted(sent) == [
        ("b1", {"c": [["aa", 2, 3], ["bb", 5, 5]]}),
        ("b2", {"c": [["cc", 0, 0]]}),
    ]
    assert relay.flush() == 0


def test_drop_forgets_pending_position():
    sent = []
    relay = CursorRelay(lambda board_id, payload: sent.append(payload))
    relay.put("b1", "aa", 1, 1)
    relay.drop("b1", "aa")
    relay.drop("nope", "aa")
    assert relay.flush() == 0
    assert sent == []


def test_ticker_thread_flushes_and_survives_errors():
    done = threading.Event()
    calls = []

    def broadcast(board_id: str, payload: dict) -> None:
        calls.append(payload)
        if len(calls) == 1:
            raise RuntimeError("boom")
        done.set()

    relay = CursorRelay(broadcast, tick_s=0.01)
    relay.start()
    try:
        relay.put("b", "aa", 1, 1)
        threading.Event().wait(0.05)
        relay.put("b", "aa", 2, 2)
        assert done.wait(2)
    finally:
        relay.stop()
    assert calls[-1] == {"c": [["aa", 2, 2]]}
