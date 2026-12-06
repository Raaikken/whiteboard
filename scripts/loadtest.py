"""Load test: N simulated users drawing on one board (docs/design/11-testing.md).

Each client joins the board and moves its pointer (cursor events at --cursor-hz, 20/s like
the browser's throttle). The first --drawers clients also draw strokes of ~1 s, with point
batches at 25/s, and a short pause between strokes. It times the ack round trip of every op
and counts the broadcasts it receives from everyone. The default (everyone drawing at once)
is the worst case; a realistic class or meeting is a few drawers and many pointers.
Run it from another machine against the Pi:

    python scripts/loadtest.py --url http://<pi>:5000 --clients 20 --seconds 60

Needs the dev requirements (python-socketio[client]). With --pid (when run on the Pi itself),
the server's RSS is sampled too.
"""

from __future__ import annotations

import argparse
import math
import multiprocessing as mp
import os
import random
import statistics
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

import socketio

PROTOCOL_VERSION = 6  # keep in step with whiteboard.protocol (the script runs without the package)
BATCH_HZ = 25
POINTS_PER_BATCH = 3
STROKE_BATCHES = 25  # about one second per stroke
PAUSE_S = 0.3


@dataclass
class Stats:
    latencies_ms: list[float] = field(default_factory=list)
    cursor_ms: list[float] = field(default_factory=list)
    errors: int = 0
    received: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)

    def add(self, ms: float) -> None:
        with self.lock:
            self.latencies_ms.append(ms)


def timed_call(sio: socketio.Client, event: str, data: dict, stats: Stats) -> dict | None:
    start = time.perf_counter()
    try:
        ack = sio.call(event, data, timeout=10)
    except socketio.exceptions.TimeoutError:
        with stats.lock:
            stats.errors += 1
        return None
    stats.add((time.perf_counter() - start) * 1000)
    if not isinstance(ack, dict) or ack.get("error"):
        with stats.lock:
            stats.errors += 1
        return None
    return ack


def cursor_now() -> dict[str, float]:
    """A cursor position that encodes the send time, to measure delivery latency.

    x holds whole seconds (mod 100000) and y the milliseconds, both within the board's
    coordinate range and its 0.01 precision.
    """
    now = time.time()
    return {"x": float(int(now) % 100_000), "y": round((now % 1) * 1000, 2)}


def run_client(n: int, args: argparse.Namespace, stats: Stats, stop: threading.Event) -> None:
    """One user: moves the pointer, and (if a drawer) draws ~1 s strokes with short pauses."""
    sio = socketio.Client(reconnection=False)
    joined = threading.Event()

    @sio.on("snapshot")
    def _snapshot(data: dict) -> None:
        nonlocal me
        me = data["you"]
        joined.set()

    def _count(*_args: object) -> None:
        with stats.lock:
            stats.received += 1

    def _cursor(data: dict) -> None:
        # The sender's clock is ours (all clients run on this machine): see cursor_now().
        ms = ((time.time() - data["x"] - data["y"] / 1000) % 100_000) * 1000
        with stats.lock:
            stats.received += 1
            stats.cursor_ms.append(ms)

    def _cursors(data: dict) -> None:
        for author, x, y in data["c"]:
            if author != me:
                _cursor({"x": x, "y": y})

    sio.on("stroke", _count)
    sio.on("cursor", _cursor)
    sio.on("cursors", _cursors)
    me = None

    sio.connect(args.url, transports=["websocket"])
    sio.emit("join", {"board_id": args.board, "v": PROTOCOL_VERSION, "name": f"load-{n}"})
    if not joined.wait(10):
        print(f"client {n}: no snapshot", file=sys.stderr)
        sio.disconnect()
        return

    rng = random.Random(n)
    x, y = rng.uniform(0, 2000), rng.uniform(0, 1500)
    angle = rng.uniform(0, 2 * math.pi)

    def step() -> list[list[float]]:
        nonlocal x, y, angle
        points = []
        for _ in range(POINTS_PER_BATCH):
            angle += rng.uniform(-0.3, 0.3)
            x += math.cos(angle) * 4
            y += math.sin(angle) * 4
            points.append([round(x, 2), round(y, 2)])
        return points

    drawer = n < args.drawers
    interval = 1 / BATCH_HZ
    cursor_every = 1 / args.cursor_hz if args.cursor_hz > 0 else math.inf
    next_cursor = time.perf_counter()
    op_id: int | None = None
    batches = 0
    pause_until = time.perf_counter() + rng.uniform(0, PAUSE_S)
    try:
        while not stop.is_set():
            t0 = time.perf_counter()
            points = step()
            if t0 >= next_cursor:
                sio.emit("cursor", cursor_now())
                next_cursor = t0 + cursor_every
            if drawer and t0 >= pause_until:
                if op_id is None:
                    payload = {"phase": "start", "color": "#1971c2", "width": 4, "points": points}
                    ack = timed_call(sio, "stroke", payload, stats)
                    op_id, batches = (ack["op_id"] if ack else None), 0
                elif batches < STROKE_BATCHES:
                    payload = {"phase": "append", "op_id": op_id, "points": points}
                    timed_call(sio, "stroke", payload, stats)
                    batches += 1
                else:
                    timed_call(sio, "stroke", {"phase": "end", "op_id": op_id}, stats)
                    op_id = None
                    pause_until = time.perf_counter() + PAUSE_S
            time.sleep(max(0.0, interval - (time.perf_counter() - t0)))
    finally:
        sio.disconnect()


def rss_mb(pid: int) -> float | None:
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) / 1024
    except OSError:
        return None
    return None


def percentile(values: list[float], q: float) -> float:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(q * len(ordered)))]


def run_worker(clients: list[int], args: argparse.Namespace, results: mp.Queue) -> None:
    """One process running some of the clients as threads (one GIL can't keep up with all)."""
    stats = Stats()
    stop = threading.Event()
    threads = []
    for n in clients:
        thread = threading.Thread(target=run_client, args=(n, args, stats, stop), daemon=True)
        thread.start()
        threads.append(thread)
        time.sleep(0.05)  # stagger the joins
    time.sleep(args.seconds)
    stop.set()
    for thread in threads:
        thread.join(timeout=15)
    results.put((stats.latencies_ms, stats.cursor_ms, stats.errors, stats.received))


def summary(values: list[float]) -> str:
    return (
        f"p50 {statistics.median(values):.1f} ms · p95 {percentile(values, 0.95):.1f} ms"
        f" · max {max(values):.1f} ms"
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--url", default="http://localhost:5000")
    parser.add_argument("--board", default="loadtest")
    parser.add_argument("--clients", type=int, default=20)
    parser.add_argument("--seconds", type=float, default=30)
    parser.add_argument(
        "--drawers", type=int, help="how many clients draw (default: all); the rest only point"
    )
    parser.add_argument(
        "--cursor-hz", type=float, default=20, help="cursor updates per client (0: none)"
    )
    parser.add_argument(
        "--procs",
        type=int,
        default=0,
        help="worker processes (default: one per CPU, up to --clients)",
    )
    parser.add_argument("--pid", type=int, help="server PID, to sample its RSS (same machine)")
    args = parser.parse_args()

    if args.drawers is None:
        args.drawers = args.clients
    procs = args.procs or min(args.clients, os.cpu_count() or 1)
    results: mp.Queue = mp.Queue()
    workers = [
        mp.Process(target=run_worker, args=(list(range(i, args.clients, procs)), args, results))
        for i in range(procs)
    ]
    for worker in workers:
        worker.start()

    peak_rss = 0.0
    deadline = time.monotonic() + args.seconds
    while time.monotonic() < deadline:
        time.sleep(1)
        if args.pid and (rss := rss_mb(args.pid)) is not None:
            peak_rss = max(peak_rss, rss)
        left = max(0, deadline - time.monotonic())
        print(f"\r{left:4.0f} s left", end="", file=sys.stderr, flush=True)
    print(file=sys.stderr)

    lat: list[float] = []
    cur: list[float] = []
    errors = received = 0
    for _ in workers:
        w_lat, w_cur, w_errors, w_received = results.get(timeout=60)
        lat += w_lat
        cur += w_cur
        errors += w_errors
        received += w_received
    for worker in workers:
        worker.join()

    if not lat and not cur:
        print("nothing was acked or delivered")
        return 1
    print(
        f"clients:     {args.clients} in {procs} procs, {args.seconds:.0f} s, board {args.board!r}"
    )
    print(f"drawing:     {args.drawers} of them; cursors at {args.cursor_hz:g}/s each")
    print(f"ops acked:   {len(lat)} ({len(lat) / args.seconds:.0f}/s), errors: {errors}")
    print(f"broadcasts:  {received} received ({received / args.seconds:.0f}/s)")
    if lat:
        print(f"ack latency: {summary(lat)}")
    if cur:
        print(f"cursor lag:  {summary(cur)}")
    if args.pid:
        print(f"server RSS:  peak {peak_rss:.0f} MB")
    ok = errors == 0 and all(percentile(v, 0.95) < 100 for v in (lat, cur) if v)
    print("target (p95 < 100 ms, no errors):", "met" if ok else "NOT met")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
