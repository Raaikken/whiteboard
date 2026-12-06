# Deploying on a Raspberry Pi 4

These steps set up the whiteboard as a systemd service on Raspberry Pi OS (64-bit). The design
behind them is in [docs/design/10-deployment-pi.md](../docs/design/10-deployment-pi.md). To run it in Docker
instead, see the "Running in Docker" section there. Don't run both at once.

## Install

```sh
# 1. A system user without a login shell or home directory.
sudo useradd --system --no-create-home --shell /usr/sbin/nologin whiteboard

# 2. The code (see "Getting the code" below), then a fresh venv built from the system
#    Python (3.11+: python3 --version). --clear empties any venv that was copied along.
sudo python3 -m venv --clear /opt/whiteboard/.venv
sudo /opt/whiteboard/.venv/bin/pip install -r /opt/whiteboard/requirements.txt /opt/whiteboard
# Must print a path under /opt/whiteboard/.venv/ (not /home/..., which the service can't see).
sudo -u whiteboard /opt/whiteboard/.venv/bin/python -c 'import whiteboard; print(whiteboard.__file__)'

# 3. Configuration (optional, but set SECRET_KEY).
sudo install -m 0640 -g whiteboard /opt/whiteboard/deploy/whiteboard.env.example /etc/whiteboard.env
sudo nano /etc/whiteboard.env

# 4. The service.
sudo cp /opt/whiteboard/deploy/whiteboard.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now whiteboard
```

### Getting the code

Raspberry Pi OS Lite doesn't include git. Either install it and clone:

```sh
sudo apt install git
sudo git clone <repo-url> /opt/whiteboard
```

or copy a checkout from your dev machine. `git archive` sends only committed files, with no `.venv`:

```sh
# on the dev machine, in the repo
git archive --prefix=whiteboard/ HEAD | ssh <user>@<pi-address> 'tar -x -C /tmp'
# on the Pi
sudo rm -rf /opt/whiteboard && sudo mv /tmp/whiteboard /opt/whiteboard && sudo chown -R root:root /opt/whiteboard
```

Don't copy a working tree that has a `.venv` in it, and don't use `pip install -e` for the service.
An editable install points into the source directory. If that directory is under `/home`, the service
can't see it (`ProtectHome=yes`) and fails with `No module named whiteboard`.

Open `http://<pi-address>:5000/`. The database is stored in `/var/lib/whiteboard/whiteboard.db`
(systemd creates the directory through `StateDirectory=`).

## Check it

```sh
systemctl status whiteboard
journalctl -u whiteboard -f                  # logs (journald only; no log files)
curl -s http://localhost:5000/healthz        # {"status": "ok", ...}; 503 if flushes are failing
```

Stopping flushes pending ops to SQLite. The journal should then show `final flush ok`:

```sh
sudo systemctl kill -s SIGTERM whiteboard && journalctl -u whiteboard -n 5
```

`Restart=on-failure` starts it again after a crash, and `WantedBy=multi-user.target` starts it at boot.
If it keeps failing, the delay between restarts grows from 2 s to 1 min, so a broken install doesn't
flood the journal. The cause is in `journalctl -u whiteboard -n 30`.

### Memory limit

The unit caps memory at `MemoryMax=400M`. Raspberry Pi kernels boot with `cgroup_disable=memory`,
so the cap is ignored until you enable the memory controller. Add it to the end of the single line in
`/boot/firmware/cmdline.txt`, then reboot:

```sh
sudo sed -i '1 s/$/ cgroup_enable=memory/' /boot/firmware/cmdline.txt && sudo reboot
# afterwards: should print 419430400, not "max" or "No such file"
cat /sys/fs/cgroup/system.slice/whiteboard.service/memory.max
```

### Troubleshooting

- **`No module named whiteboard`**: the venv has no installed copy of the package, or an editable one that points
  outside `/opt`. Check with the import command in step 2. To fix, stop the service, run step 2 again
  (`venv --clear`, then `pip install`), and start the service.
- **`Address already in use`**: something else is on port 5000, perhaps a manual `python -m whiteboard`
  or the Docker container. Stop it, or set `WHITEBOARD_PORT` in `/etc/whiteboard.env`.
- **`unable to open database file`**: `WHITEBOARD_DB` points outside `/var/lib/whiteboard`. Under
  `ProtectSystem=strict`, that is the only writable path.

## Find it by name (mDNS)

Raspberry Pi OS runs avahi, so the Pi is reachable as `<hostname>.local` from most laptops and
phones on the LAN. Set the hostname to `whiteboard` (`sudo raspi-config` → System Options →
Hostname) and use `http://whiteboard.local:5000/`.

## Update

```sh
cd /opt/whiteboard && sudo git pull
sudo .venv/bin/pip install -r requirements.txt .
sudo systemctl restart whiteboard
```

Without git, stop the service, copy a new checkout as in "Getting the code" (this replaces the
venv too), run step 2 again, and start the service. The database is not under `/opt`, so it isn't touched.

The database schema is migrated on start. A database from a newer version is refused, so it is never damaged.

## Maintenance

Run these with the service stopped (`sudo systemctl stop whiteboard`), as the service user:

```sh
cd /opt/whiteboard
# Compact the database file.
sudo -u whiteboard WHITEBOARD_DB=/var/lib/whiteboard/whiteboard.db .venv/bin/python -m whiteboard vacuum
# Undo the last "clear" on a board (once per clear).
sudo -u whiteboard WHITEBOARD_DB=/var/lib/whiteboard/whiteboard.db .venv/bin/python -m whiteboard restore-clear <board-id>
```

Backup: `sudo sqlite3 /var/lib/whiteboard/whiteboard.db ".backup /home/pi/whiteboard-backup.db"` works
while the service is running. Without the `sqlite3` CLI, stop the service and copy `whiteboard.db*`.
Each board can also be downloaded as JSON from the export menu, or from `/b/<board-id>/export.json`.

## Load test

From a laptop on the same network (dev requirements installed):

```sh
python scripts/loadtest.py --url http://<pi-address>:5000 --clients 20 --seconds 60
```

It reports the round-trip latency of the server's echo (p50/p95/max). Watch the server's memory
alongside it with `systemctl status whiteboard` (the `Memory:` line) or `ps -o rss= -C python`. Target: 20
clients, p95 < 100 ms, RSS < 150 MB.
