# 0003: Server-authoritative ordering (`seq`, `op_id`). No CRDTs.

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
Several users draw on the same board at once. Every client must converge to the same
picture, and late joiners must be able to rebuild it. Every client is permanently
connected to one server, and offline editing is not a requirement.

## Decision
The server is the single source of truth:
- Every accepted mutation gets a per-board, strictly increasing integer `seq`, assigned
  inside `Board.apply(op)` under the board lock.
- Every object created on the board (stroke, shape, text) gets an `op_id`, which is the `seq` of
  the op that created it. Clients **never** invent IDs. They get them from the Socket.IO
  ack of the creating event (see [design/02](../design/02-protocol.md)).
- The server broadcasts accepted ops in `seq` order to the room. Clients apply them in `seq`
  order, and if they detect a gap they re-join to receive a snapshot.

## Consequences
- Conflict resolution is trivial: last `seq` wins (for example, erasing an object that another user
  is still drawing removes it, and later appends to it are rejected with `unknown_object`).
- The sender draws optimistically. Its own ops are echoed back to it in the ordered stream, and it
  drops its local preview once its stroke has ended. (Acks alone can't carry the order, because Flask-SocketIO
  sends them after the board lock is released.)
- No offline editing, and no peer-to-peer.
- `seq` must survive restarts, so it is persisted (`boards.last_seq`, see [design/04](../design/04-persistence.md)).

## Alternatives considered
- **CRDT (Yjs/Automerge)**: needs a JS build step or vendored libraries, and adds complexity
  that an always-online LAN tool doesn't need. Out of scope per CLAUDE.md.
- **Client-generated UUIDs**: removes one ack round-trip, but violates the invariant and lets
  clients collide with or forge IDs.
