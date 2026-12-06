# 0007: Vanilla JS, no frontend build step

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
The client is one page: a `<canvas>`, a toolbar, and a Socket.IO connection. The project is
deployed by copying the repo to a Pi. A Node toolchain would be a second ecosystem to install
and keep updated.

## Decision
- Plain ES modules (`<script type="module">`) in `src/whiteboard/static/js/`, served as-is
  by Flask. No bundler, transpiler or npm.
- The Socket.IO JS client is a **vendored**, version-pinned file at
  `static/vendor/socket.io.min.js`, so the Pi needs no internet access. Its major version
  must match the python-socketio protocol (Socket.IO v4/v5 client for python-socketio 5.x).
- Templates use Jinja2 (`src/whiteboard/templates/`).

## Consequences
- Edit-refresh development with no build. Debugging is direct, because the source is what runs.
- No TypeScript. Use JSDoc type comments where they help.
- Target evergreen browsers (ES2020+, Pointer Events, `canvas.toBlob`).
- When upgrading Flask-SocketIO, re-vendor the JS client and record the version in
  `static/vendor/README.md`.

## Alternatives considered
- **React/Vue/Svelte + Vite**: out of scope per CLAUDE.md, and heavy for one canvas page.
- **CDN-hosted Socket.IO client**: breaks on LANs without internet access.
