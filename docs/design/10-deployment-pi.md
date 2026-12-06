# 10: Deployment on the Raspberry Pi

**Status:** Draft · **Related ADRs:** [0001](../adr/0001-flask-socketio-threading-mode.md),
[0002](../adr/0002-single-process-in-memory-state.md), [0009](../adr/0009-optional-docker-container.md)

## Goal
A Pi 4 on the LAN boots straight into a running whiteboard, restarts it on failure, logs to
journald, and keeps the SD card healthy.

## Design

### Configuration (env vars, read only in `config.py` via `create_app()`)
| Var | Default | Notes |
|---|---|---|
| `WHITEBOARD_DB` | `./whiteboard.db` (dev), `/var/lib/whiteboard/whiteboard.db` (systemd), `/data/whiteboard.db` (Docker) | The parent dir must be writable (WAL creates `-wal`/`-shm` files) |
| `WHITEBOARD_PORT` | `5000` | |
| `WHITEBOARD_HOST` | `0.0.0.0` | Bind only to the LAN interface if needed |
| `SECRET_KEY` | random per start (with a logged warning) | Reserved: the app keeps no Flask sessions (it has no auth, and skipping the cookie check per Socket.IO event saves CPU). Set it anyway |
| `WHITEBOARD_LOG_LEVEL` | `INFO` | Logs go to stderr → journald/Docker |

Tunables from [02](02-protocol.md)–[04](04-persistence.md) (flush interval, caps) are constants in code, not env vars,
until there is a need.

### Bare-metal / systemd (primary)
- Install path `/opt/whiteboard` (a git checkout), with a venv at `/opt/whiteboard/.venv` created from the system `python3`.
- `deploy/whiteboard.service`:
  ```ini
  [Unit]
  Description=Shared whiteboard
  After=network-online.target
  Wants=network-online.target

  [Service]
  Type=simple
  User=whiteboard
  WorkingDirectory=/opt/whiteboard
  EnvironmentFile=-/etc/whiteboard.env
  Environment=WHITEBOARD_DB=/var/lib/whiteboard/whiteboard.db
  ExecStart=/opt/whiteboard/.venv/bin/python -m whiteboard
  Restart=on-failure
  RestartSec=2
  RestartSteps=5          # back off to RestartMaxDelaySec when it keeps failing
  RestartMaxDelaySec=60
  KillSignal=SIGTERM
  TimeoutStopSec=15
  StateDirectory=whiteboard
  # hardening
  NoNewPrivileges=yes
  ProtectSystem=strict
  ProtectHome=yes
  PrivateTmp=yes
  MemoryMax=400M          # needs cgroup_enable=memory on Pi kernels (deploy/README.md)

  [Install]
  WantedBy=multi-user.target
  ```
- Logs go to stdout/stderr → journald (`journalctl -u whiteboard -f`). Never write log files.
  Werkzeug's per-request access log (which includes every Socket.IO poll) is only shown at
  `WHITEBOARD_LOG_LEVEL=DEBUG`.
- `python -m whiteboard` exits with code 2 on an invalid env var and 1 if the database can't be
  opened, with a one-line error in the journal. `python -m whiteboard vacuum` compacts the DB file.
- [deploy/README.md](../../deploy/README.md) has the install steps (create the user, clone, venv, `pip install .`, copy the
  unit, `systemctl enable --now`), mDNS, updates, maintenance commands and the load test.
  `deploy/whiteboard.env.example` is the template for `/etc/whiteboard.env`.
- The server sets `TCP_NODELAY` on its sockets. Without it, Nagle's algorithm and delayed ACKs added
  ~40 ms to every op round trip, because an op's echo and its ack are two small writes back to back.

### Running in Docker (optional, [ADR 0009](../adr/0009-optional-docker-container.md))
```sh
cp .env.example .env            # set SECRET_KEY
docker compose up -d --build    # or: just docker-up
docker compose logs -f whiteboard
```
- The image builds natively on the Pi (linux/arm64). To build on x86 for the Pi, use
  `docker buildx build --platform linux/arm64 -t whiteboard .`
- The DB is in the named volume `whiteboard-data` at `/data`. Back it up with
  `docker compose run --rm -v "$PWD:/backup" whiteboard sh -c 'cp /data/whiteboard.db* /backup/'` while the service is stopped,
  or use `sqlite3 .backup` from the host.
- Logs: by default json-file, capped at 2×5 MB. On the Pi, prefer journald:
  `docker compose -f compose.yaml -f compose.journald.yaml up -d`.
- `restart: unless-stopped` stands in for systemd's `Restart=on-failure`. `stop_grace_period: 15s` allows the final flush.
- Don't run the systemd service and the container at the same time.

### Resource budget (Pi 4, 2 GB+)
Target < 150 MB RSS and p95 < 100 ms at 20 users. Measure with `scripts/loadtest.py`
(see [11-testing](11-testing.md)). Measured on the Pi 4: 40–57 MB RSS, and 43 % of one core with 20 users
only pointing, rising to 73 % with 3 of them drawing. CPU per outgoing message is the limit. All 20 drawing
at once saturates one core (p95 ~106 ms). Batching was considered and rejected; see
[ADR 0010](../adr/0010-batched-op-broadcasts.md).

The journal on Raspberry Pi OS is in memory by default (`/var/log/journal` doesn't exist), which spares the SD
card but loses logs on reboot. To keep them, `sudo mkdir -p /var/log/journal` and set a size cap such as
`SystemMaxUse=50M` in `/etc/systemd/journald.conf`.

## Edge cases
- The Pi loses power → systemd starts the service at boot, and at most one flush interval is lost.
- The SD card is full → flush failures are logged and `/healthz` returns 503. Drawing continues in memory until `MAX_BUFFERED_OPS` is reached.
- The port is in use (two deployments) → it fails fast with a clear log line.

## Testing
- A `create_app()` test with env vars set → the config is parsed. A missing or invalid port → a clear error.
- Manual: `systemctl kill -s SIGTERM whiteboard` → the journal shows "final flush ok". The same with `docker compose stop`.

## Open questions
- Should we use mDNS (`whiteboard.local`) through avahi, which Pi OS already has, and document it? Yes, docs only.
