# 03: Board state and op log

**Status:** Draft · **Related ADRs:** [0003](../adr/0003-server-authoritative-seq.md),
[0005](../adr/0005-op-log-with-snapshot-compaction.md)

## Goal
One place, `Board.apply(op)`, where every mutation is validated against the current state, ordered,
applied and queued for persistence. All of this happens under that board's lock.

## Design

### Types (`board.py`)
```python
@dataclass
class Board:
    id: str
    seq: int                         # last assigned seq
    snapshot_seq: int                # seq covered by the last persisted snapshot
    objects: dict[int, Object]       # op_id → object, insertion order = z-order
    ops_since_snapshot: int          # ops applied since the last snapshot (the ops are in the DB)
    point_count: int
    clients: set[str]                # connected sids
    last_active: float
    lock: threading.Lock

class BoardRegistry:
    def get_or_load(self, board_id: str) -> Board: ...
    def release(self, board_id: str, sid: str) -> None: ...
    def evict_idle(self, now: float) -> None: ...   # called by the flusher tick
```

`Board.apply(op: ParsedOp, author: str) -> AppliedOp` (raises `OpError(code)`):
1. Check preconditions against the state (object exists, author owns the open stroke, caps).
2. `self.seq += 1`. For create ops, `op_id = self.seq`.
3. Mutate `objects` / `open_strokes` / `point_count`.
4. Increment `ops_since_snapshot` and call `storage.enqueue(board_id, applied_op)`.
5. If `ops_since_snapshot > COMPACT_AFTER_OPS`, set `needs_compaction`. The flusher picks it up, so
   compaction stays off the handler thread.

Op semantics:
| Op | Effect |
|---|---|
| `stroke start` | New stroke object with `open=True`, owned by the author |
| `stroke append` | Extend points. Requires: exists, open, same author, within the point cap |
| `stroke end` | `open=False`. Repeated ends are a no-op without a new seq (idempotent) |
| `shape`, `text` | New closed object |
| `erase` | Remove the listed objects that exist. Erasing an open stroke closes it too |
| `update` | For each listed object that exists: add `(dx, dy)` to every coordinate (stroke points, shape `x1..y2`, text `x, y`), then replace the given properties the object type supports (`color`, `width`, `fill`, `size`, `text`; see [02](02-protocol.md)). Any author may update any object. If any target is an open stroke, reject the whole op with `object_open`. If no target exists, there is no op and no seq. Z-order and `op_id` are unchanged |
| `clear` | Remove all objects. Triggers compaction (a snapshot of an empty board) |
| (internal) `stroke autoclose` | Emitted for each open stroke when its author disconnects |

### Compaction
Done by the flusher thread:
1. Under `board.lock`, copy `objects` (shallow-copy the lists) and `seq`.
2. Outside the lock, serialize to JSON and call `storage.write_snapshot(board_id, seq, data)`, which deletes ops `<= seq`
   in the same transaction.
3. Under the lock again, set `snapshot_seq` and subtract the ops the snapshot covered from `ops_since_snapshot`.

### Memory budget (Pi 4, worst case per board at the caps)
Points stored as `array('d')` would take 2 M points × 16 B ≈ 32 MB per board at the cap. A typical board (≈ 50 k points) is under 1 MB. With `MAX_BOARDS_IN_MEMORY = 50` plus
idle eviction, the server stays under about 150 MB RSS in realistic use. Points are stored as
`array('f')` (float32), which halves memory. Precision is fine for 2-decimal coordinates up to about 10⁵.
Each loaded board also keeps a trash of erased objects for undo ([16](16-undo-redo.md)): at most 1 000 objects and
100 000 points (≈ 0.8 MB), in memory only. `erase` fills it, `restore` and `clear` empty it, and replay never fills it.
`Board.lines_at` maps a box shape's id to the lines attached to it ([17](17-attached-lines.md)). It is rebuilt on
load, kept current by every op, and keeps entries for erased targets so a restore can re-attach their lines.

## Limits / Numbers
`COMPACT_AFTER_OPS = 2000`, `MAX_OBJECTS_PER_BOARD = 20_000`, `MAX_POINTS_PER_BOARD = 2_000_000`,
`BOARD_IDLE_EVICT_S = 600`, `MAX_BOARDS_IN_MEMORY = 50` (evict the least recently used idle board first, and
reject the join with `board_full` if none is idle).

## Edge cases
- The author disconnects mid-stroke → autoclose op(s) are broadcast so other clients stop showing a "live" stroke.
- The board is cleared while someone is drawing → their open stroke is removed. Their next append gets `unknown_object`.
- Compaction runs while ops are being applied → the snapshot covers `seq <= snapshot_seq`. Newer ops stay in the DB and are replayed on load.
- Two users move the same object at the same time → offsets are additive, so both moves apply in `seq` order and every client ends in the same place.
- Two users change the same property (color, text) at the same time → last `seq` wins, the same on every client.
- An object is moved while its author is still drawing it → rejected with `object_open`. Once the stroke ends (or autocloses on disconnect), it can be moved.
- An object is erased while another user drags it → their `update` finds no target, so there is no op. The client drops its local preview.
- `seq` must never repeat after a restart → it is loaded as `max(boards.last_seq, max(ops.seq))`.

## Testing
Pure unit tests, no Flask: each op type, each precondition error, seq monotonicity,
caps, autoclose, `update` (moves and edits every object type, ignores properties a type doesn't have, ignores unknown ids, rejects the whole op if a target is open, rejects `text` with several ids, concurrent moves add up), compaction while concurrent ops are applied (threads + a barrier), and
consistency between snapshot and later ops (loading the snapshot and replaying the ops after it equals the live state).

## Open questions
- Moving and editing objects (position, color, width, fill, text size and content) is supported through the `update` op (M3b). Resolved.
