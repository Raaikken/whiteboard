# 0005: Op log with periodic snapshot compaction

- **Status:** Accepted
- **Date:** 2026-12-05

## Context
An append-only op log is natural for broadcasting and persistence. But stroke `append`
ops are tiny and numerous, and erased or cleared objects linger in the log. On its own the log
grows without bound in RAM and on disk, and replaying it on join gets slower over time.

## Decision
Each board keeps:
1. **Materialized state**: `objects: dict[op_id, Object]` in z-order (insertion order),
   which is what the board looks like right now.
2. A **counter of ops since the last snapshot**. The ops themselves are only in the DB (`ops` table),
   which avoids holding stroke points twice in RAM.

**Compaction** serializes the materialized state into a snapshot at the current `seq`,
persists it (replacing the previous snapshot), deletes persisted ops `<= snapshot_seq`,
and resets the counter. It runs when the counter exceeds `COMPACT_AFTER_OPS`
(default 2000), when a board is evicted from memory, and after `clear`.

Hard caps reject new content with `board_full` once they are exceeded: `MAX_OBJECTS_PER_BOARD` (default
20 000) and `MAX_POINTS_PER_BOARD` (default 2 000 000).

## Consequences
- Joining sends the materialized state, which is always O(objects) and never O(history).
- History before the snapshot is gone, so there is no time-travel replay and no undo past it.
  Undo, if added, works on objects, not raw ops (see [design/08](../design/08-erase-clear-undo.md)).
- Memory per board is bounded by the caps. See the budget in [design/03](../design/03-board-and-op-log.md).

## Alternatives considered
- **Keep the full log forever**: unbounded growth.
- **Snapshot only, no op log**: each flush would rewrite the whole board, which means more SD writes.
