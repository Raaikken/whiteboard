# Developer commands. Run `just` to list them.

venv := ".venv"
bin := venv / "bin"
port := env_var_or_default("WHITEBOARD_PORT", "5000")

default:
    @just --list

# Create the venv and install runtime + dev deps (editable package install)
setup:
    python3 -m venv {{venv}}
    {{bin}}/pip install -r requirements.txt -r requirements-dev.txt
    {{bin}}/pip install -e .

# Run the dev server with debug reload
dev:
    {{bin}}/flask --app whiteboard run --host 0.0.0.0 --port {{port}} --debug

# Run the server as in production (socketio.run)
run:
    {{bin}}/python -m whiteboard

# Run tests; extra args go to pytest, e.g. `just test tests/test_board.py -x`
test *args:
    {{bin}}/pytest {{args}}

# Lint
lint:
    {{bin}}/ruff check .

# Format
fmt:
    {{bin}}/ruff format .

# Client unit tests for the pure JS modules (needs Node 22+)
test-js:
    node --test tests/js/*.test.mjs

# Lint, format check and tests (run before considering a task done)
check:
    {{bin}}/ruff check .
    {{bin}}/ruff format --check .
    {{bin}}/pytest
    node --test tests/js/*.test.mjs

# Browser end-to-end scenarios (needs Node 22+ and Chromium)
e2e *args:
    node scripts/e2e.mjs --python {{bin}}/python {{args}}

# Build the runtime and test images
docker-build:
    docker compose build whiteboard test

# Start the server container in the background
docker-up:
    docker compose up -d --build whiteboard

# Stop the server container (keeps the data volume)
docker-down:
    docker compose down

# Run ruff + pytest in a clean container
docker-test:
    docker compose build test
    docker compose run --rm test
