# 0009: Docker as an optional run and test environment

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
Developers want a reproducible way to run the tests and the server without setting up a
venv, and some Pi owners would rather run containers. The primary target is still a bare Pi
under systemd ([design/10](../design/10-deployment-pi.md)), where the main concerns are
SD-card writes, RAM, and journald logging.

## Decision
Provide a multi-stage `Dockerfile` and a `compose.yaml` as an **optional** alternative:

- `base` stage: `python:<ver>-slim` (a multi-arch image, so it builds natively for linux/arm64 on the Pi
  and amd64 on dev machines). Runs as a non-root user, and the DB lives at `/data/whiteboard.db` on a named
  volume. An exec-form `CMD ["python", "-m", "whiteboard"]` runs Python directly as PID 1, so it
  receives SIGTERM from `docker stop`.
- `test` stage: `base` plus the dev deps and `tests/`. It runs `ruff` + `pytest`.
- `compose.yaml`: a `whiteboard` service (restart `unless-stopped`, rotated json-file logs,
  memory limit) and a `test` service behind the `test` profile.
- `compose.journald.yaml`: an optional override that sends container logs to journald on the Pi.

Rules:
- Still **one process, one container** ([0002](0002-single-process-in-memory-state.md)). No
  replicas, and never two containers on the same DB file.
- Only use base packages that have ARM64 builds. No `apt-get install build-essential` to compile wheels.
- Configuration uses the same env vars as bare-metal (`WHITEBOARD_DB`, `WHITEBOARD_PORT`, `SECRET_KEY`).

## Consequences
- `docker compose run --rm test` gives a clean, reproducible test run on any machine.
- On the Pi the container costs about 50–80 MB of extra image layers and a little RAM. json-file logs
  write to the SD card, so they are capped in size, or journald is used through the override.
- The DB is not visible on the host filesystem by default (named volume). Use a bind mount
  if you want direct access.
- systemd remains the documented default. The two deployment forms must not run at the same time
  on the same port or DB.

## Alternatives considered
- **Docker as the only deployment**: adds Docker to every Pi install, which is unnecessary for a single Python process.
- **Alpine base**: musl means fewer prebuilt wheels and more compile risk on ARM.
