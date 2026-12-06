# 0010: Batch op broadcasts per board tick

- **Status:** Rejected (2026-12-05). The Pi 4 meets the target with up to 10 of 20 users drawing at once (below),
  so the current one-message-per-op design stays and ADR 0003's echo-before-ack ordering is unchanged.
  Revisit only if real use shows lag.
- **Date:** 2026-12-05

## Context
Every accepted op is broadcast to the whole room, one Socket.IO message per op per client
([ADR 0003](0003-server-authoritative-seq.md)). A drawing client sends about 25 stroke batches/s, so with
N clients and D of them drawing, the server writes about 25·D·N messages/s. In the threading server,
each message passes through Flask-SocketIO, engineio's per-socket writer thread, simple-websocket
and wsproto framing, all in Python under one GIL.

M5 load test on an x86 dev machine (one core is several times faster than a Pi 4 core). Cursors are
already coalesced ([design/07](../design/07-cursors-presence.md)):

| 20 clients, 10 s | server CPU | ops/s | ack p95 | cursor p95 |
|---|---|---|---|---|
| none drawing (pointers only) | 22 % | 0 | — | 51 ms |
| 3 drawing | 47 % | 60 | 10 ms | 52 ms |
| all 20 drawing | 118 % (saturated) | 316 | 83 ms | 123 ms |

About 1 200 outgoing messages/s cost about 25 % of a fast core. A Pi 4 could saturate with only a few
users drawing at once.

Measured on the Pi 4 (4 GB, Raspberry Pi OS trixie, Python 3.13, run as a plain process; load
generated from another machine over the LAN, so latencies include the network). Each run is 20
clients for 40 s; CPU is the server process, where 100 % is one core:

| drawing (of 20) | server CPU | ops/s | ack p95 | cursor p95 | peak RSS |
|---|---|---|---|---|---|
| 0 (pointers only) | 43 % | 0 | — | 82 ms | 57 MB |
| 3 | 73 % | 57 | 51 ms | 73 ms | 45 MB |
| 6 | 78 % | 115 | 44 ms | 70 ms | 47 MB |
| 10 | 98 % | 187 | 56 ms | 86 ms | 51 MB |
| 20 | 120 % (saturated) | 265 | 106 ms | 142 ms | 55 MB |

No errors in any run, no thermal throttling (60 °C peak). The target (p95 < 100 ms) holds up to
10 simultaneous drawers out of 20 users; it is missed only when all 20 draw at once, by a small
margin. The Pi did better than the x86 estimate predicted. On x86 the load generator ran on the same
machine and competed for CPU.

## Decision
Rejected: "Do nothing" (see Alternatives). The proposal is kept here for reference:

### Proposal
Queue each board's accepted ops and flush them every ~25 ms (and right away when the queue
gets large) as one `ops` message: `{ops: [[event, payload], …]}` in `seq` order. The cursor
relay's ticker and the same message could carry both. Acks stay immediate.

## Consequences
- Up to 20× fewer outgoing messages when many people draw at once, and up to ~25 ms more latency for
  broadcasts.
- The ordering in ADR 0003 changes: a sender may now get the ack for an op before that op arrives in the
  stream. The client must keep its preview until the op arrives, which it already does for strokes. The
  shape and text tools would need the same treatment.
- Every op event handler on the client becomes a loop over `ops`; tests use a flush helper.

## Alternatives considered
- **Do nothing**: fine if the Pi meets the target for realistic use (a few drawers, many pointers).
- **Lower the client batch rate** (40 → 60 ms): about a third fewer messages, but strokes look choppier for others.
- **Coalesce stroke appends per stroke on the server**: fewer messages for the same total, but more
  complex than batching everything per board.
- **Another server stack** (eventlet/gevent, ASGI): rejected in [ADR 0001](0001-flask-socketio-threading-mode.md).
