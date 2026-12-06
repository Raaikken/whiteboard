# 14: MQTT message card

**Status:** Implemented in M7 (2026-12-05).

## Goal
One of the main uses of the board is designing MQTT messages. A message gets its own object, a **card**, which
shows at a glance:
- who publishes it and who receives it
- the topic, QoS and retain flag
- the payload
- how often it is sent
- notes.

Teams can lay out and discuss a whole topic tree on the board and export it as a spec.

## Design

### Model
- A new object type, `mqtt`, created with a new event, `mqtt`.
- Each card is self-contained: the sender and receiver are device names typed on the card, not links to other
  objects ([ADR 0011](../adr/0011-mqtt-message-card.md)).
- Each field is edited and conflict-checked on its own (see Editing).

| Field | Type | Rule | Default |
|---|---|---|---|
| `x`, `y` | number | top-left corner, board coordinates | — |
| `w` | number | card width, `MQTT_W_RANGE` | 320 |
| `topic` | string | 1–`MQTT_TOPIC_MAX` chars, see Topic rules | required |
| `qos` | int | 0, 1 or 2 (`bool` rejected) | 0 |
| `retain` | bool | | false |
| `sender` | string | 1–`MQTT_DEVICE_MAX` chars, one line | required |
| `receiver` | string | 1–`MQTT_DEVICE_MAX` chars, one line; several subscribers are comma-separated (`Dashboard, Logger`) | required |
| `rate` | string | 0–`MQTT_RATE_MAX` chars, one line, free text: `every 10 s`, `on change`, `on boot` | `""` |
| `payload` | string | 0–`MQTT_PAYLOAD_MAX` chars, newlines and tabs allowed | `""` |
| `notes` | string | 0–`MQTT_NOTES_MAX` chars, newlines allowed | `""` |
| `color` | color | accent color of the header band | toolbar color |

The card's height isn't stored. The client computes it from the content at width `w`. The server's bounds checks
(moving, `COORD_MAX`) use `x`, `y` and `w`, because the height is always far below `COORD_MAX`.

### Topic rules
The server validates topics the way an MQTT broker would, so a design can't contain a topic that won't work.
- **Basic rules:** a topic is 1–256 characters, with no control characters and no NUL.
- **Spaces:** leading and trailing whitespace is rejected. MQTT allows it, but it is almost always a typo.
- **Levels:** levels are separated by `/`, and empty levels (`a//b`, a leading `/`) are allowed, as in MQTT.
- **Wildcards:**
  - `+` must fill a whole level.
  - `#` must fill the whole last level.
  - `sensors/+/temp` and `sensors/#` are valid; `sensors/t+` and `sensors/#/x` are rejected.
  - A topic with wildcards is valid and shown with a **pattern** badge, because it describes a subscription.
- **System topics:** topics starting with `$` (such as `$SYS/...`) are allowed.

### Payload
- **Storage:** the payload is opaque text on the server. It is stored exactly as typed and never parsed,
  so the server stays simple. All parsing, formatting and checking happens in the client (`static/js/payload.js`).
- **Four kinds:** the client classifies every payload as one of these:

| Kind | When | Card shows | Badge |
|---|---|---|---|
| **typed** | parses as typed notation (below) and contains at least one type | formatted typed notation, highlighted | `typed ✓`, plus `⚠ n unknown types` if any |
| **JSON** | valid plain JSON with no types: an example payload | pretty-printed, 2-space indent, highlighted | `JSON ✓` |
| **invalid** | starts with `{` or `[` but parses as neither | as typed | red `invalid: <reason> at line:col` |
| **text** | anything else, such as `ON`, `21.5`, or a description of binary data | plain monospace | — |

An empty payload shows *(no payload)* in gray. The parsed and highlighted lines are cached per object, keyed by
the payload string, so redraws don't parse again.

### Typed payload notation
The usual way to design a payload is JSON in which each field's **value is its type**. The notation is
JSON plus the additions below; every plain JSON document is also valid notation.

```
{
  "temp": int16,
  "unit": "C",
  "humidity?": uint8,
  "state": "on" | "off" | "error",
  "name": char[16],
  "mac": uint8[6],
  "samples": [uint16],
  "readings": [{"t": uint32, "v": float}],
  "error": string | null
}
```

**Types.** A type is a bare identifier. Quoted type names are accepted too (`"temp": "int16"`), and
Format turns them bare. The known types are:

| Type | Meaning | JSON Schema (AsyncAPI export, [15](15-asyncapi.md)) |
|---|---|---|
| `int`, `uint` | integer of unspecified size; `uint` ≥ 0 | `integer` (`minimum: 0` for `uint`) |
| `int8` `int16` `int32` `int64` | signed integer of that size | `integer` with min/max of the range |
| `uint8` `uint16` `uint32` `uint64` | unsigned integer of that size | `integer` with min 0 and the max of the range |
| `float`, `double` | 32- and 64-bit floating point | `number` (`format: float` / `double`) |
| `bool` | true or false | `boolean` |
| `char` | one character | `string`, `minLength`/`maxLength` 1 |
| `string` | text of any length | `string` |
| `bytes` | binary data carried in JSON as base64 | `string`, `contentEncoding: base64` |

An unknown identifier, such as a typo or a project-specific type like `timestamp`, is still accepted. It is
highlighted with a wavy underline and counted in the badge (`⚠ 1 unknown type: tmestamp`), and exported as a
schema with only a description.

**Additions to JSON:**
- **Fixed size:** `T[N]`, with N from 1 to 65 535.
  - `char[16]` is a string of at most 16 characters (`maxLength: 16`).
  - Any other `T[N]` is an array of exactly N items, such as `uint8[6]`.
- **Variable arrays:** `[T]` is an array of any length, where T is any value in the notation, objects
  included (`[{"t": uint32}]`). A literal array with several items, such as `[1, 2]`, stays a constant.
- **Optional fields:** a key ending in `?` (`"humidity?": uint8`) may be missing from the message. The `?` is
  not part of the field name. A key that really ends in a question mark is written `"name?"`.
- **Unions and enums:** `A | B | …` means one of the alternatives. Each alternative is a type or a literal:
  - all literals form an enum: `"on" | "off"`
  - a type and `null` make a nullable field: `string | null`
  - any other mix also works: `uint16 | "auto"`
- **Constants (mixed with examples):** a plain JSON value means that exact value, so `"unit": "C"` is always
  `"C"`.
  - A quoted string that is exactly a known type name is read as that type, not as a constant.
  - A constant string that happens to equal a type name is written with an escape: `"int16"`.

**Grammar.** It is JSON's grammar, with value extended:
```
value   = union
union   = single ("|" single)*
single  = object | array | STRING | NUMBER | "true" | "false" | "null" | typeref
typeref = IDENT ("[" DIGITS "]")?            IDENT = [A-Za-z_][A-Za-z0-9_]*
array   = "[" (value ("," value)*)? "]"      exactly one item that is or contains a type → [T]
```
`true`, `false` and `null` keep their JSON meaning and can't be type names. Whitespace is free, as in JSON.
Comments aren't supported; use the card's notes.

**Formatting.** The **Format** button in the editor rewrites the payload in canonical form:
- two-space indent
- bare types
- ` | ` between union alternatives
- one field per line
- arrays of plain scalars kept on one line.

The card always shows the formatted form of a typed or JSON payload, but the stored text changes only when
Format is pressed. Formatting keeps the order of the keys.

**Highlighting.** Keys, types, constants and punctuation each get their own color, with the `?` of an optional
key in gray. Unknown types get a wavy underline.

**Editor status.** It updates live as you type:
- `typed (12 fields)`
- `typed (3 fields), 1 unknown type: tmestamp`
- `JSON example`
- `text`
- `invalid: expected "," or "}" at 4:12`

With the editor open, the payload textarea also has a gutter mark on the line with the error.

### Card layout
```
┌───────────────────────────────────────┐
│ sensors/kitchen/temp     QoS 1  R  ⚠  │  header band in `color`, white text; topic in monospace
├───────────────────────────────────────┤  badges: QoS n, R (retain), pattern (wildcards), ⚠ (conflict)
│ Sensor A  ──▶  Broker, Dashboard      │  sender → receiver, wrapped if long
│ ⏱ every 10 s                          │  only when rate is set
│ ┌───────────────────────────────────┐ │
│ │ {                         typed ✓ │ │  payload box: monospace, light-gray background
│ │   "t": int16,                     │ │
│ │   "unit": "C",                    │ │
│ │   "rssi?": int8                   │ │
│ │ }                                 │ │
│ └───────────────────────────────────┘ │
│ Sent after each sample; retained so   │  notes: italic, wrapped
│ new dashboards get the last value.    │
└───────────────────────────────────────┘
```
- **Sizes:** the topic is set at 15 units and the body at 13, so they scale with zoom like everything else.
  Long topics and lines wrap; monospace text may break anywhere.
- **Zoomed out** (card narrower than 80 px on screen): only the frame, the header band and the topic are drawn, to
  keep rendering cheap and boards with many cards readable.
- The PNG export draws the full card at every zoom level.

### Creating and editing
- **Tool:** an `MQTT` toolbar button, with shortcut `M`. Clicking the board opens the **message editor** at
  that spot. Save creates the card; Cancel creates nothing. Topic, sender and receiver are required, and Save stays
  disabled until they are filled in.
- **Message editor:** an HTML form panel, not drawn on the canvas.
  - Fields: topic, QoS (segmented 0/1/2), retain checkbox, sender, receiver, rate, payload, notes.
  - Payload is a monospace textarea. Under it are the live status (see Typed payload notation) and a
    **Format** button, which rewrites typed or JSON payloads in canonical form.
  - Keys: Ctrl+Enter saves, Escape cancels. In the textareas, Enter inserts a newline.
- **Suggestions:**
  - The sender and receiver inputs suggest the device names already used on this board, through a
    `<datalist>`. This keeps names consistent (`Sensor A` instead of a mix of `sensor-a` and `SensorA`).
  - The topic input suggests the board's existing topics.
- **Opening an existing card:** double-click it with the select tool, or press Enter with one card selected.
- **Saving an edit:** the client sends `update` with only the fields that changed since the editor opened. Two
  people editing different fields of one card don't overwrite each other. On the same field, the last write wins.
- **Remote changes while open:** if the card changes remotely while the editor is open, fields the user hasn't
  touched update to the new values, and touched fields keep the user's text.
- **Card erased mid-edit:** the editor closes with a notice.
- **Other edits:** cards can be moved, multi-selected, erased and recolored like other objects. Resizing
  changes the width only, with handles on the left and right edges (`update {w}`).

### Conflict warnings
Cards that share **exactly the same topic** must agree. The client checks this whenever cards change:
- **What is compared:** `qos`, `retain`, and the payload in canonical formatted form, so whitespace and quoted
  versus bare types don't count. An empty payload means "not specified" and never conflicts.
- **Typed versus example:** a typed payload and a JSON example on the same topic don't conflict. The example
  is not checked against the types.
- **Wildcard cards:** topics with wildcards are subscription patterns and take no part in the check.

**What the user sees:**
- Each card in conflict shows a `⚠` badge in its header.
- Its editor lists the other cards with that topic and what differs (`QoS 1 vs 0`). Clicking one pans the view
  to it.
- The Markdown export has a **Conflicts** section.

The check is client-side, with no server state or protocol involved, and it doesn't block saving. Designs often
pass through inconsistent states.

### Duplicate (all object types)
Ctrl+D duplicates the selection 16 units down and to the right, and selects the copies. A message is often a
variation of another one, such as the same device with another topic.
- **Shapes, text and cards:** each copy is sent as a normal create op, so the server needs no change.
- **Strokes:** each copy is sent as `stroke` start, append batches, then end.

### Export
- **PNG and JSON:** these already include cards, with no extra work.
- **MQTT messages (Markdown):** a new item in the export menu. It is built client-side, like the PNG export,
  and downloads `<board>-mqtt.md`.
  - Contents: one table sorted by topic, with columns topic, QoS, retain, sender, receiver and rate.
  - After the table, one section per message with the payload in a fenced block, and the notes. The fence is
    `json` for JSON examples and plain for typed and text payloads. Typed payloads are written in canonical form.
  - If there are conflicts, a **Conflicts** section lists them.
  - Use it to paste into a README or wiki.

## Protocol changes ([02](02-protocol.md) is updated when this is implemented)
- **New create event `mqtt`:** payload `{x, y, w?, topic, qos?, retain?, sender, receiver, rate?, payload?, notes?, color}`,
  ack `{op_id, seq}`. The broadcast and snapshot object carries every field after normalization.
- **New `update` properties for cards:**

  | Property | Ids |
  |---|---|
  | `dx`, `dy`, `color`, `qos`, `retain`, `w` | any number |
  | `topic`, `sender`, `receiver`, `rate`, `payload`, `notes` | exactly one |

  The rule is general: properties holding a whole text (`text`, `label`, and the card's text fields)
  need exactly one id.
- **Protocol version:** M7 shipped separately from [13](13-shapes-and-labels.md), so it bumps the version to 3.

## Limits / Numbers
| Constant | Value |
|---|---|
| `MQTT_TOPIC_MAX` | 256 chars |
| `MQTT_DEVICE_MAX` | 128 chars (sender, receiver) |
| `MQTT_RATE_MAX` | 64 chars |
| `MQTT_NOTES_MAX` | 1 000 chars |
| `MQTT_PAYLOAD_MAX` | 8 000 chars |
| `MQTT_W_MIN` – `MQTT_W_MAX` | 160–1 200, default `MQTT_W_DEFAULT` 320 |

The largest card is about 9.6 k characters. Even at 3 bytes per character in UTF-8 that is about 29 KiB,
below the 64 KiB message limit. Cards count toward the board's
object and op caps like any other object.

## Edge cases
- A topic with wildcards gets the pattern badge (see Topic rules); an invalid wildcard is `invalid_payload` with a
  message naming the level.
- A device name with a newline, or a blank required field, is `invalid_payload`.
- The same topic appears on two cards with different QoS, retain or payloads. That is allowed, because designs
  evolve, and both cards get the conflict badge (see Conflict warnings).
- A payload that is 8 000 characters of typed notation on one line: formatting makes it tall. The card grows,
  and nothing is clipped.
- `int64` and `uint64` values above 2^53 can't be represented exactly in JSON numbers. The type is allowed and
  exported as is, with a description that mentions this.
- Payload JSON that is valid but huge, such as 8 000 characters on one line: pretty-printing makes it tall. The
  card grows; nothing is clipped.
- A card is erased while someone else's editor is open on it: the editor closes, and nothing is sent.

## Testing
- **`payload.js` (pure functions, tested under Node with `node --test`, no browser needed):**
  - Classification: typed, JSON, invalid or text.
  - Every addition to JSON, accepted and rejected: `T[N]` bounds, `[T]` versus literal arrays, optional keys,
    unions, quoted type names, the escaped constant.
  - Error positions.
  - Format: idempotent, keeps key order, turns quoted types bare. Formatting any valid plain JSON payload and
    parsing it with `JSON.parse` gives back the same value.
  - Conflict detection: canonical comparison, and the empty-payload and wildcard rules.
- **`parse_mqtt`:** table tests for each field, covering length, type, `bool` as qos, and newlines in one-line
  fields. Topic rules get their own table of valid and invalid topics, including wildcards, `$SYS` and empty
  levels.
- **`update` on cards:** single-id fields with two ids are rejected; qos and retain apply to a mixed selection
  and skip non-cards.
- **Two-client tests:**
  - A creates a card and B receives it.
  - A updates `payload` and B updates `qos` on the same card: both changes survive.
- **Storage:** a card survives flush, restart and compaction; JSON export contains it.
- **e2e:**
  - create a card through the editor, and check the other client renders it
  - type a typed payload, press Format and check the canonical text, then break it and check the error
    position
  - check that device-name suggestions appear
  - Ctrl+D duplicates a card
  - two cards with the same topic and different QoS both show the conflict badge
  - the Markdown export contains the table row and the Conflicts section.

## Open questions
None.

Resolved (2026-12-05):
- JSON example payloads are not checked against a typed payload on the same topic.
- The payload limit is its own constant, `MQTT_PAYLOAD_MAX` = 8 000 characters.
- Conflicting cards on the same topic get a warning (see Conflict warnings).
- The broker is always implicit: cards don't name it.
- Typed payloads are part of this milestone (see Typed payload notation). AsyncAPI export and import are
  [15](15-asyncapi.md), milestone M8.
