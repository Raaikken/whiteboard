# 0014: Attached line ends, with endpoint coordinates owned by the server

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
Lines and arrows between boxes should follow the boxes when they move ([design/17](../design/17-attached-lines.md)).
This is the first time one object's geometry depends on another's. The decision is who computes the dependent
coordinates, and how they reach every client without breaking the invariants:
- the server is authoritative ([0003](0003-server-authoritative-seq.md))
- each outgoing message is expensive on the Pi ([0010](0010-batched-op-broadcasts.md))
- clients must never disagree about the board.

## Decision
A line end may reference a box shape (`start`/`end`: target id plus an optional fixed anchor). The **server**
recomputes the stored endpoint coordinates of affected lines whenever a target's geometry changes. It sends
them **inside the broadcast of the op that caused the change**, as an `attached` list that clients apply as-is.
Clients refine floating ends to the exact outline only when drawing.

## Consequences
- **No extra messages:** one op is still one broadcast, and moving a box with ten arrows costs one message.
- **No drift:** clients don't re-derive geometry for state, so differences in rounding between Python and JS can't
  make them disagree. Server and client each keep a reverse index (target → lines).
- **Stored coordinates are always usable:** export, a target that has been erased, and future importers can rely
  on them. The drawn outline intersection is a client-side refinement on top.
- **Objects now depend on each other:** an op on one object can change others. Update, restore, duplicate and
  undo all have to account for this. Doc 17 lists the rules.
- **Erasing a target leaves dangling references**, which are harmless because ids are never reused. Undoing the erase
  attaches the ends again.
- `PROTOCOL_VERSION` 6.
- This does not reverse [0011](0011-mqtt-message-card.md): MQTT cards stay self-contained and are not targets.

## Alternatives considered
- **Clients derive the endpoints from the bindings and the server stores only the bindings:** this needs no
  `attached` list. But stored coordinates go stale (export, erased targets), and every client must reproduce the
  same arithmetic exactly.
- **The client that moves a box also sends `update`s for its lines:** extra ops and messages per move, races between
  users moving the two ends, and a stale result when that client disconnects in between.
- **Routing (orthogonal or curved connectors):** much more geometry and UI. Straight segments match the existing
  line kinds. Routing can be a later `routing` property without changing the data model.
