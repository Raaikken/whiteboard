# 08: Erase, clear and undo

**Status:** Draft · undo moved to [16](16-undo-redo.md)

## Goal
Users can remove content predictably, and concurrent edits never leave clients disagreeing.

## Design

### Erase: object eraser
- The eraser removes **whole objects**. The client hit-tests locally (bounding box → distance to segment
  ≤ eraser radius + stroke width/2) and sends `erase {op_ids}`. While the eraser is dragged, the ids are
  batched every 40 ms like strokes.
- The server removes the ids that exist and broadcasts one `erase` op with the ids it actually removed.
  If none existed, it sends no op and no seq, and the ack is `{seq: null}`.
- *Rejected for v1:* a pixel/area eraser (splitting strokes, or drawing an "eraser stroke" that masks). Splitting
  needs new object ids per fragment and geometry code. Masking makes export and hit-testing
  harder. Revisit if users ask for it.

### Clear
`clear {}` removes every object. The UI asks for confirmation. Anyone can clear, because there's no auth.
Before compacting after a clear, keep the pre-clear snapshot as a single
"last cleared" backup row (`snapshots_backup`), so an accidental clear can be restored once with an
admin command. This is cheap insurance for a shared board.

Restore with the server stopped: `python -m whiteboard restore-clear <board_id>`. The cleared objects
come back underneath anything drawn since the clear (they keep their original `op_id`s, which are all
lower), and the backup row is deleted, so a restore works once per clear.

### Undo
Implemented in M9, see [16](16-undo-redo.md). The client-only sketch that used to be here (re-create objects under
new ids on redo) is replaced by a server-side trash and a `restore` op that keep the original ids
([ADR 0013](../adr/0013-undo-with-server-trash-and-restore.md)). Clear stays out of per-user undo.

## Edge cases
- Erasing an open stroke that someone else is drawing → it is removed, and the author's appends get `unknown_object`. The author's client stops the stroke.
- Concurrent erase of the same object by two users → the first wins. The second is a no-op with no seq.
- Erase payload with 10 000 ids → `too_large` (`MAX_ERASE_IDS = 500`).

## Testing
Board unit tests for erase (existing, missing, mixed ids, open stroke), clear (resets objects, triggers
compaction), and no seq consumed for a no-op erase. Two-client tests for erase and clear broadcasts.

## Open questions
- Should clearing require a "clear for everyone?" confirmation that shows who is connected? Yes, show the count of users.
- Should we restore the clear backup through the UI, or only through the CLI? CLI only.
