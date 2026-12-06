# 11: Testing strategy

**Status:** Draft

## Goal
Fast, deterministic tests that cover validation, board semantics, persistence and the
multi-client behavior that real-time features depend on.

## Design

### Layout
```
tests/
  conftest.py          # fixtures
  test_protocol.py     # parse_* validators (table-driven)
  test_board.py        # Board.apply semantics, caps, compaction (no Flask)
  test_storage.py      # SQLite round-trips, flush triggers, migrations
  test_events.py       # Socket.IO handlers, two-client tests
  test_routes.py       # HTTP routes, JSON export, /healthz
  test_config.py       # env var parsing
```

### Fixtures (`conftest.py`)
- `config(tmp_path)`: `Config.from_env({"WHITEBOARD_DB": ..., "SECRET_KEY": "test"})`, built from an explicit
  mapping, so tests never depend on the process env. `app(config)`: `create_app(config)` with `TESTING` set.
  Code constants such as the flush interval are overridden with `monkeypatch` where a test needs it.
- `client_a`, `client_b`: `socketio.test_client(app)`, already joined to the same board.
- `flush(app)`: a helper that forces a synchronous flush, so tests never sleep for the timer.
- A clock injection point in `storage`/`board` (a `now: Callable[[], float]`) for eviction and flush-timer tests.

### The two-client pattern (required for every event or op)
```python
def test_stroke_broadcast(client_a, client_b):
    ack = client_a.emit("stroke", {"phase": "start", "color": "#000000",
                                   "width": 2, "points": [[0, 0]]}, callback=True)
    assert ack["op_id"] == ack["seq"]
    received = [m for m in client_b.get_received() if m["name"] == "stroke"]
    assert received[0]["args"][0]["op_id"] == ack["op_id"]
    assert received(client_a, "stroke") == received_by_b  # sender gets the same stream
```

### Concurrency tests
Use real threads against `Board.apply` (no Flask) with a `threading.Barrier`. Assert that the seqs are unique and
contiguous and that `objects` match a sequential replay of the applied ops.

### Running
- Local: `pytest` / `just test`. A single test: `pytest tests/test_board.py::test_erase_open_stroke -x`.
- Lint gate: `ruff check . && ruff format --check .`. `just check` runs lint, pytest and the JS unit tests.
- JS unit tests: `just test-js` (`node --test tests/js/*.test.mjs`, Node 22+) for the pure client modules
  (`payload.js`, `mqtt-model.js`, `asyncapi.js`, `history.js`, and the attached-line geometry in `shapes.js`). Fixtures live in `tests/js/fixtures/`.
- AsyncAPI export validation (manual, M8): export a board with cards of every payload kind, a wildcard topic and a
  conflict, both board-wide and for one device, then run `npx @asyncapi/cli validate <file>.yaml` on each.
  While the menu item is hidden, open the export dialog from the browser console:
  `import("/static/js/asyncapi-ui.js").then(m => m.openExportDialog(whiteboard))`. Once both files pass, set
  `ASYNCAPI_EXPORT_ENABLED = true` in `static/js/asyncapi-ui.js` and update the status line in [15](15-asyncapi.md).
  It downloads the official CLI, so it isn't part of any recipe.
- Docker (no venv needed): `just docker-test` (= `docker compose build test && docker compose run --rm test`).
  This runs ruff and pytest inside the `test` image stage against the *installed* package, which also checks that
  `static/` and `templates/` are included as package data.

### Client end-to-end (`just e2e`)
`scripts/e2e.mjs` starts the server on a temp DB, opens headless Chromium tabs on the same board and
drives them over the Chrome DevTools Protocol (real pointer and keyboard events). It checks that the
tabs converge to the same state and that strokes actually render. It needs Node 22+ and Chromium,
so it is a dev tool, not part of `just check`. Add a scenario for each client-visible feature.
Note: tabs are brought to the front before input, because browsers pause animation frames and
throttle timers in background tabs.

### Client (manual checklist)
Two browser windows on the same board, one on a phone if possible:
1. Draw in A → it appears in B within about 100 ms, smoothly.
2. Shapes, text, erase, move, recolor, text edit and clear all sync. Editing a stroke that the other window is still drawing is refused. Clear asks for confirmation.
3. Kill the server mid-stroke and restart it → both clients reconnect and show the same board.
4. Zoom and pan don't affect what the other user sees.
5. Export a PNG (view and board) and export the JSON.
6. Cursors with names appear and disappear when a tab closes.

### Load test (M5, *Accepted*)
`scripts/loadtest.py` uses `python-socketio[client]` (pure Python, dev-only) to simulate N clients. Each one
moves its pointer at `--cursor-hz` (20, like the browser). The first `--drawers` of them (default: all, the worst
case) also draw ~1 s strokes at 25 batches/s. It reports the op ack round trip and the cursor delivery lag
(p50/p95/max). Cursor lag is measurable because the senders encode their clock in the coordinates, and all
clients run on one machine. With `--pid` it also reports the server's RSS (when run on the server's machine).
The clients are spread over processes (`--procs`), because a single Python process can't receive 20 clients'
broadcasts fast enough and would measure itself.

```sh
python scripts/loadtest.py --url http://<pi>:5000 --clients 20 --seconds 60               # worst case
python scripts/loadtest.py --url http://<pi>:5000 --clients 20 --drawers 3 --seconds 60   # realistic
```
Target: 20 clients, p95 < 100 ms, no errors. The x86 and Pi 4 results are in [ADR 0010](../adr/0010-batched-op-broadcasts.md).
On the Pi 4 the target holds up to 10 of 20 users drawing at once.

## Open questions
- Is CI wanted (GitHub Actions running `docker compose run --rm test`, which is arm64-capable through QEMU)? No
