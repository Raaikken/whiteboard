# 02: Socket.IO protocol

**Status:** Draft · **Source of truth in code:** `src/whiteboard/protocol.py` (keep this doc in sync)
· **Related ADRs:** [0003](../adr/0003-server-authoritative-seq.md)

## Goal
A small, versioned, strictly validated set of events. Every payload is size-limited, and
anything invalid is rejected with an `error` event. A bad payload never crashes the
handler or corrupts the board.

## Design

### Conventions
- All coordinates are **board-space floats** (finite, within `±COORD_MAX`). They are never screen pixels.
- A point is `[x, y]` (a 2-element array, not an object, to keep payloads small). Pressure is not used.
- Colors are `"#rrggbb"` (lowercase hex). Widths are board-space units.
- Every op the server broadcasts carries `seq` (int, per board, strictly increasing) and the
  originator's `author` (an ephemeral per-connection display id, *not* an auth identity).
- Every accepted op is broadcast to the **whole room, sender included**, while the board lock is held.
  Each client therefore receives one stream in `seq` order and applies its own ops from it like anyone
  else's. (The ack can't carry the ordering: Flask-SocketIO sends it only after the handler returns, by
  which time another client's op may already have gone out.)
- A client creates an object, then learns its `op_id` from the **Socket.IO ack**. Until then it
  buffers follow-up events, such as stroke appends (see [06-client-canvas](06-client-canvas.md)).
- Each client's events are handled in the order sent (`async_handlers=False`, so they run on that
  client's own thread), so a client's stroke batches are never reordered.
- After join, a client is in exactly one board room, `board:<id>`. Events sent before `join` → `error not_joined`.

### Client → server
| Event | Payload | Ack | Notes |
|---|---|---|---|
| `join` | `{v: 1, board_id: str, name?: str}` | — (server emits `snapshot`) | `board_id` matches `^[a-z0-9][a-z0-9-]{0,63}$`. Joining another board leaves the current one. |
| `stroke` | `{phase: "start", color, width, points: [[x,y],…]}` | `{op_id, seq}` | Starts a freehand stroke. `points` holds 1–`MAX_POINTS_PER_BATCH` points. |
| `stroke` | `{phase: "append", op_id, points}` | `{seq}` | Only the author of the stroke, and only while it is open. |
| `stroke` | `{phase: "end", op_id}` | `{seq}` | Closes the stroke. The server auto-closes open strokes when the author disconnects. |
| `shape` | `{kind, x1, y1, x2, y2, color, width, fill?: color\|null, label?: str, label_size?: number, start?: Anchor\|null, end?: Anchor\|null}` | `{op_id, seq}` | Shapes are sent once, when finished (the client previews locally while dragging). Box kinds: `rect`, `roundrect`, `ellipse`, `diamond`, `cylinder`, `cloud`; line kinds: `line`, `arrow` ([13](13-shapes-and-labels.md)). `label` holds 0–`MAX_LABEL_LEN` chars, where empty or whitespace-only means no label. Newlines and tabs are allowed. `label_size` defaults to 16. `start`/`end` attach a line kind's `x1,y1`/`x2,y2` end to a box shape (M10, [17](17-attached-lines.md)): `Anchor = {op_id, fx?, fy?}`, where `fx, fy` (0–1, both or neither, rounded to 0.001) pin the end to that point of the box and without them it floats on the outline. The target must be a box shape on the board, and both ends can't name the same one (`invalid_payload`); box kinds can't have anchors. The server replaces the coordinates of attached ends with computed ones. |
| `text` | `{x, y, text, size, color}` | `{op_id, seq}` | `text` holds 1–`MAX_TEXT_LEN` chars and must not be blank. Newlines and tabs are allowed; other control characters are rejected. `(x, y)` is the top-left of the first line. |
| `mqtt` | `{x, y, w?, topic, qos?, retain?, sender, receiver, rate?, payload?, notes?, color}` | `{op_id, seq}` | An MQTT message card (M7, [14](14-mqtt-message-card.md)). `(x, y)` is the top-left corner; the height follows the content. `w` is in `MQTT_W_MIN`–`MQTT_W_MAX` (default `MQTT_W_DEFAULT`). `topic` is checked like a broker would: 1–`MQTT_TOPIC_MAX` chars, no control characters, no leading or trailing whitespace, `+` only as a whole level, `#` only as the whole last level. `qos` is the integer 0, 1 or 2 (default 0); `retain` a boolean (default false). `sender`, `receiver` (≤ `MQTT_DEVICE_MAX`, required) and `rate` (≤ `MQTT_RATE_MAX`) are single lines, trimmed by the server. `payload` (≤ `MQTT_PAYLOAD_MAX`) and `notes` (≤ `MQTT_NOTES_MAX`) are free text with newlines and tabs, stored as sent: the server doesn't parse the payload. |
| `erase` | `{op_ids: [int, …]}` | `{seq}` | Removes whole objects (see [08](08-erase-clear-undo.md)). Duplicate ids are dropped and unknown ids ignored; the broadcast lists only the ids actually removed. If all are unknown, there is no op and the ack is `{seq: null}`. |
| `restore` | `{op_ids: [int, …]}` (1–`MAX_RESTORE_IDS`) | `{seq, op_ids}` | Brings erased objects back from the board's in-memory trash with their `op_id`, at their z-order position (op_id order); used by undo and redo (M9, [16](16-undo-redo.md)). Only ids in the trash are restored; the ack lists them. If none is in the trash but some are on the board already, there is no op and the ack is `{seq: null}`; if none is either, `not_restorable` (the trash is lost on restart and eviction, emptied by `clear`, and capped). A stroke erased while open comes back closed. Counts against the board caps like a create. |
| `update` | `{op_ids: [int, …], dx?, dy?, color?, width?, fill?, size?, text?, label?, label_size?, kind?, x1?, y1?, x2?, y2?, w?, qos?, retain?, topic?, sender?, receiver?, rate?, payload?, notes?}` | `{seq}` | Moves and/or edits objects (M3b, M6, M7). At least one property is required. `dx`/`dy` move by a board-space offset (both default to 0). The other fields replace the property on every target that has it (see below). `start`/`end` (M10: attach or detach one end of a line, `null` detaches) follow the same rules as in `shape`. `text`, `label`, `start`, `end`, the geometry `x1, y1, x2, y2` and the card's text fields (`topic`, `sender`, `receiver`, `rate`, `payload`, `notes`) are allowed only with exactly one `op_id`. Clients send only the fields that changed, so concurrent edits of different fields of one card both survive. Geometry must be sent with all four coordinates, and not together with `dx`/`dy`. Anyone may update any object. The op is rejected as a whole with `object_open` if any target is a stroke that is still being drawn. Unknown ids are ignored. If all are unknown, there is no op. |
| `clear` | `{}` | `{seq}` | Removes every object. Board settings stay. |
| `settings` | `{asyncapi_version?: str}` | `{seq}` | Board settings (M8, [15](15-asyncapi.md)). At least one setting; each is one line, trimmed, at most `SETTINGS_MAX_LEN[name]` chars, and `""` unsets it. Settings that already have the sent value are dropped; if none changed there is no op and the ack is `{seq: null}`. |
| `cursor` | `{x, y}` | none | Ephemeral, throttled, never persisted, no `seq` (see [07](07-cursors-presence.md)). |

Which `update` properties apply to which object (others are ignored for that object, so a mixed selection can be recolored in one op):

| Property | stroke | shape | text | mqtt |
|---|---|---|---|---|
| `dx`, `dy`, `color` | yes | yes | yes | yes |
| `width` | yes | yes | — | — |
| `fill` (color or `null`) | — | yes | — | — |
| `label`, `label_size` | — | yes | — | — |
| `kind` | — | yes, within its family (box or line) | — | — |
| `x1`, `y1`, `x2`, `y2` | — | yes (resize) | — | — |
| `size`, `text` | — | — | yes | — |
| `w` (card width), `qos`, `retain` | — | — | — | yes |
| `topic`, `sender`, `receiver`, `rate`, `payload`, `notes` | — | — | — | yes |

If `text` is sent and the single target is not a text object → `invalid_payload`. The same applies to `label` or geometry on
a target that is not a shape, and to a card text field on a target that is not a card. A `kind` that would move any targeted shape between a box kind and a line kind
rejects the whole op with `invalid_payload`. All values follow the same
validation and ranges as when the object is created.

Ack shape on failure: `{error: code, message}`. The server also emits an `error` event to the
sender, so fire-and-forget clients still notice.

### Server → client
| Event | Payload |
|---|---|
| `snapshot` | `{v, board_id, seq, you, objects: [Object…], settings: {asyncapi_version}, users: [{author, name, color}]}`. `objects` is in z-order. `you` is the receiver's own `author` id. |
| `stroke` / `shape` / `text` / `mqtt` / `erase` / `update` / `clear` / `settings` | The client payload after normalization, plus `seq`, `author`, and `op_id` for create ops. Sent to the whole room, including the sender. |
| `update`, `restore`: `attached` | When the op moved or resized a box shape, moved an attached line, changed `start`/`end`, or restored an object that lines are attached to, the broadcast also carries `attached: [{op_id, x1, y1, x2, y2, start, end}, …]`: the final coordinates and attachments of every affected line ([17](17-attached-lines.md)). Clients and op-log replay apply it as-is, so nothing is derived twice. A line moved without its shapes appears here with the detached ends set to `null`. Omitted when empty. |
| `restore` | `{seq, author, objects: [Object…]}`: the restored objects in full, as in the snapshot, in op_id order. Clients insert each at its op_id position. The op log stores the same payload, so replay never needs the trash. |
| `cursors` | `{c: [[author, x, y], …]}`: the latest position of each author who moved since the last tick, one message per board every 50 ms. It can include the receiver's own author, which the receiver ignores (see [07](07-cursors-presence.md)). |
| `presence` | `{joined?: {author, name, color}, left?: author}` |
| `error` | `{code, message, event?}` |

`Object` (in snapshots and JSON export):
```jsonc
{"op_id": 12, "type": "stroke", "author": "a3f", "color": "#1e1e1e", "width": 2.0,
 "points": [[0.0, 0.0], [1.5, 2.0]], "open": false}
{"op_id": 15, "type": "shape", "kind": "rect", "x1": 0, "y1": 0, "x2": 10, "y2": 5,
 "color": "#000000", "width": 1.0, "fill": null, "label": "Broker", "label_size": 16.0}
{"op_id": 19, "type": "text", "x": 3, "y": 4, "text": "hi", "size": 16, "color": "#000000"}
{"op_id": 23, "type": "mqtt", "x": 40, "y": 60, "w": 320.0, "topic": "sensors/kitchen/temp",
 "qos": 1, "retain": true, "sender": "Sensor A", "receiver": "Broker, Dashboard",
 "rate": "every 10 s", "payload": "{\n  \"temp\": int16\n}", "notes": "", "color": "#1971c2"}
```

### Error codes
`invalid_payload`, `too_large`, `not_joined`, `unknown_object`, `not_owner`,
`stroke_closed`, `object_open`, `not_restorable`, `board_full`, `rate_limited`, `protocol_version`, `server_error`.

### Validation rules (`protocol.py`)
- Parse into frozen dataclasses with explicit type checks. Reject unknown keys so bugs surface early.
- Reject `bool` where a number is expected (in Python `True` is an `int`), as well as NaN and ±inf.
- Normalize: round coordinates to 2 decimals (smaller payloads and DB size), lowercase colors.
- No dependency on pydantic or similar (keeps ARM wheels and RAM out of the picture). Hand-written validators are enough.

## Limits / Numbers (defaults, constants in `protocol.py`)
| Constant | Value |
|---|---|
| `PROTOCOL_VERSION` | 6 (M10; 5 in M9, 4 in M8, 3 in M7, 2 in M6, 1 until then) |
| `MAX_POINTS_PER_BATCH` | 256 |
| `MAX_POINTS_PER_STROKE` | 10 000 |
| `MAX_TEXT_LEN` | 2 000 chars |
| `MAX_LABEL_LEN` | 500 chars |
| `MAX_NAME_LEN` | 32 chars |
| `MQTT_TOPIC_MAX` | 256 chars |
| `MQTT_DEVICE_MAX` | 128 chars (sender, receiver) |
| `MQTT_RATE_MAX` | 64 chars |
| `MQTT_PAYLOAD_MAX` | 8 000 chars |
| `MQTT_NOTES_MAX` | 1 000 chars |
| `SETTINGS_MAX_LEN` | `asyncapi_version`: 32 chars |
| `MQTT_W_MIN` – `MQTT_W_MAX` | 160 – 1 200 (default `MQTT_W_DEFAULT` 320) |
| `MAX_ERASE_IDS` | 500 |
| `MAX_RESTORE_IDS` | 500 |
| `TRASH_MAX_OBJECTS`, `TRASH_MAX_POINTS` | 1 000 objects, 100 000 points per board (`board.py`; oldest evicted first) |
| `MAX_UPDATE_IDS` | 500 |
| `COORD_MAX` | 1 000 000 (board is effectively unbounded but finite) |
| `WIDTH_RANGE` | 0.5 – 200 |
| `TEXT_SIZE_RANGE` | 6 – 400 |
| Max raw message (`max_http_buffer_size`) | 64 KiB |
| Server-side cursor cap | 30/s per connection (excess is dropped silently) |
| Server-side op rate cap | 100 ops/s per connection → `rate_limited` |

## Edge cases
- An append arrives for a stroke that was erased by someone else → `unknown_object`. The client stops sending for that stroke.
- An append would exceed `MAX_POINTS_PER_STROKE` → `too_large`. The client ends the stroke and starts a new one seamlessly.
- The ack is lost because of a disconnect → on reconnect the client gets a snapshot and drops its pending local state.
- An `update` targets a stroke that is still open → `object_open`, and nothing changes. The client keeps the selection and can retry after the stroke ends.
- An `update` would push any point outside `±COORD_MAX` → `invalid_payload`, and nothing changes.
- The client's protocol `v` doesn't match → `error protocol_version` and the server disconnects. The page shows a "reload" banner.

## Testing
- Table-driven tests for every `parse_*` function: valid, missing field, wrong type, bool-as-number, NaN, over limit, unknown key.
- Two-client test for each event: A sends, B receives the normalized op with `seq`, and A gets the ack.

## Open questions
- Should coordinates be quantized to 0.1 or 0.01 board units? Quantize to 0.01.
- Should strokes carry smoothing hints, or should we always smooth on render? Render-only.
