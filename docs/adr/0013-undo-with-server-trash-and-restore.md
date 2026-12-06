# 0013: Undo through a server-side trash and a `restore` op

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
Doc [08](../design/08-erase-clear-undo.md) sketched undo as purely client-side: undo of a create sends `erase`,
and redo creates the object again from a copy kept in the tab. Working it out showed problems with that sketch:
- A re-created object gets a new `op_id` (ADR 0003) and lands on top of the z-order. Every later history entry that
  names the old id would have to be remapped, in every tab.
- A stroke can hold 10 000 points, more than the 64 KiB cap on a received message, so it would come back as dozens of
  `stroke append` ops, each with its own seq and broadcast (ADR 0010 measured how costly per-message fan-out is).
- Undoing an erase of someone else's object would need the client to have kept a full copy of everything it
  erased.

## Decision
`erase` moves objects into a bounded, in-memory **trash** per board. A new **`restore {op_ids}`** op moves them back
with their original `op_id` and z-order position. The broadcast and the logged op carry the full objects, so replay
and late joiners don't depend on the trash. Undo history stays on the client, per tab. Details are in doc
[16](../design/16-undo-redo.md).

## Consequences
- Ids are stable across undo and redo, so the client history never remaps ids. A redo is one small message
  regardless of the object's size.
- Z-order stays **op_id order**. That is now an invariant that a future reordering feature ("bring to front")
  would have to replace with an explicit z field.
- Up to `TRASH_MAX_POINTS` per loaded board of extra memory. No extra SD-card writes, because the trash is not
  persisted. The cost: undoing an erase doesn't survive a server restart or board eviction.
- One new event and `PROTOCOL_VERSION` 5.
- `restore` is a create-like op. It is validated, rate-limited and counted against `MAX_OBJECTS_PER_BOARD`.

## Alternatives considered
- **Client-only undo (the doc 08 sketch):** no server change, but ids change on redo, big strokes take many ops,
  and erased objects have to be kept in every tab. Rejected for the reasons in Context.
- **Client sends the full object back with its old `op_id`:** clients would be choosing ids (against ADR 0003),
  and large strokes still exceed the incoming message cap.
- **Persist the trash in snapshots:** survives restarts, but adds SD-card writes and snapshot size for a rare case.
  It can be added later without a protocol change.
- **Server-side history (one undo stack per user):** the server would have to keep track of who each user is
  across reconnects, without auth. The client already knows what it did.
