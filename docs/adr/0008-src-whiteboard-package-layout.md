# 0008: `src/whiteboard/` package layout

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
The run commands (`flask --app whiteboard`, `python -m whiteboard`) need an importable
package named `whiteboard`. The earlier layout put modules directly in `src/`, which would make
the package `src`.

## Decision
Use the standard src layout:

```
pyproject.toml            # package metadata + ruff/pytest config
requirements.txt          # runtime deps (Flask, Flask-SocketIO, simple-websocket)
requirements-dev.txt      # pytest, ruff
src/whiteboard/
  __init__.py             # create_app(), socketio instance
  __main__.py             # python -m whiteboard → socketio.run(...)
  config.py               # env var parsing (WHITEBOARD_*, SECRET_KEY)
  events.py  protocol.py  board.py  storage.py  routes.py
  static/  templates/     # package data, so they are found after a non-editable install
tests/
deploy/whiteboard.service
Dockerfile  compose.yaml  justfile
```

- Local development uses an editable install: `pip install -e .`.
- The Docker image uses a regular install (`pip install .`). `pyproject.toml` must include
  `static/**` and `templates/**` as package data.

## Consequences
- Tests import the installed package, not the working tree by accident, which catches
  packaging mistakes (for example, missing static files) early.
- A `pip install -e .` step is required after cloning.

## Alternatives considered
- **Flat `whiteboard/` at the repo root**: no install step is needed, but packaging errors are easier to miss.
- **`src/` as the package**: the import name `src` is meaningless, and the commands would need renaming.
