# 07: Cursors and presence

**Status:** Draft · **Related:** [02-protocol](02-protocol.md)

## Goal
Users see who else is on the board and where their pointers are. This adds no persistence and
negligible server load.

## Design
- When a client connects, the server assigns an `author` id: a short random token (`secrets.token_hex(3)`)
  for each connection, plus a color picked from a fixed palette of 12 colors (round-robin per board).
  The `name` comes from `join` (optional, ≤ 32 chars). The client remembers the last name in `localStorage`.
- `presence` events: `joined` is sent to the others when someone joins, and `left` on disconnect or leave. The `snapshot.users` list
  bootstraps the newcomer.
- `cursor {x, y}` from the client is throttled **client-side** to ≤ 20/s and sent only when the pointer has moved
  by ≥ 1 screen px.
- The server **coalesces** them (`cursors.py`, *Accepted* in M5 after the load test): it keeps the latest
  position per author per board, and a ticker thread broadcasts one `cursors {c: [[author, x, y], …]}`
  message per board every 50 ms to the whole room. There is no seq, no board lock and no persistence, and
  a position queued by someone who has since left is dropped. Relaying each event to each other client would
  take N×(N−1)×20 messages/s (7 600 at 20 users), which nearly saturated a fast x86 core on its own.
  Coalesced, it is N×20 (400).
- The server **drops** cursor events beyond 30/s per connection (a token bucket kept in the per-sid session dict).
- The client renders remote cursors in the overlay layer, with the name label and the color. It hides a cursor after 5 s
  without an update, and removes it on `presence left`.

## Limits / Numbers
20/s client throttle, 30/s server cap, 50 ms server tick, 5 s client-side stale timeout. With 20 users moving
their pointers: about 400 messages/s in and 400 out, which took 22 % of an x86 core in the load test, and a
cursor lag of p95 ≈ 50 ms (half of it the wait for the next tick). If the Pi struggles, the tick can go to
100 ms.

## Edge cases
- A cursor event arrives before `join`, or is malformed → drop it silently (no error spam).
- Renaming: the status-bar name button stores the new name and re-joins the same board; the others see
  `left` then `joined` (a new color may be assigned). The `clear` confirm dialog counts the others from
  the user list.
- The same user has two tabs open → that shows as two authors. This is acceptable without auth.

## Testing
- Two clients: both move; after a flush B receives one `cursors` message with each author's latest position.
  Nothing is enqueued to storage. Other boards receive nothing.
- Server cap: 100 cursor events in a burst → about 30 are accepted into the relay.
- Relay unit tests: coalescing, drop on leave, the ticker survives a failing broadcast.
- Presence: B joins and A gets `joined`. B disconnects and A gets `left`.
