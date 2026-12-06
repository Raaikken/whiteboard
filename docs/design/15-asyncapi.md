# 15: AsyncAPI export and import

**Status:** Implemented in M8 (2026-12-05). js-yaml 5.5.0 is vendored ([ADR 0012](../adr/0012-vendor-js-yaml.md)).
**The export menu item is hidden** (`ASYNCAPI_EXPORT_ENABLED = false` in `static/js/asyncapi-ui.js`) until the
exported files have passed the AsyncAPI CLI validator ([11](11-testing.md)). Import stays in the menu.

## Goal
The MQTT cards on a board ([14](14-mqtt-message-card.md)) become a machine-readable spec that other tools
(code generators, documentation, brokers' ACL planning) can use. An existing spec can be loaded onto a board to
discuss and change it.

**Format:** [AsyncAPI](https://www.asyncapi.com/) **3.0**, written as YAML. Import also accepts JSON.

## Design

### Where it runs
Everything runs client-side, like the PNG and Markdown exports.
- **Server:** gets no new endpoints and no new dependencies. Imported cards reach the server as normal `mqtt`
  create ops.
- **Server:** the only server change is the board setting `asyncapi_version` (see "Version"), a `settings` op
  like any other ([02](02-protocol.md)).
- **YAML library:** js-yaml is vendored as `static/vendor/js-yaml.mjs` and loaded with a dynamic `import()` the
  first time export or import is used, so normal page loads don't pay for it.
- **Modules:** `static/js/asyncapi.js` holds the mapping, export and import as pure functions (tested under
  Node); `static/js/asyncapi-ui.js` holds the dialogs, file picker and sending.

### Export: board → AsyncAPI
Export menu → **AsyncAPI (YAML)…** opens a dialog with two fields:
- **Scope:** *Whole board* downloads `<board>-asyncapi.yaml`, one document describing every device. *Only
  <device>* downloads `<board>-<device id>-asyncapi.yaml`, that application's own document (the usual AsyncAPI
  style): only its operations, and the channels and messages they use. Its title is `<board>: <device>`.
- **Version:** `info.version`, prefilled from the board setting. Changing it saves the setting for everyone
  (a `settings` op) before the download. Empty means `1.0.0`.

The broker is implicit, so `servers` is left out.

```yaml
asyncapi: 3.0.0
info:
  title: kitchen-sensors          # board id
  version: 1.2.0                  # the board setting asyncapi_version, or 1.0.0
defaultContentType: application/json
channels:
  sensors_kitchen_temp:           # topic with every char outside [A-Za-z0-9_] replaced by "_"; suffixed _2, _3 if taken
    address: sensors/kitchen/temp
    messages:
      sensorsKitchenTemp:         # one message per card on this topic; suffixed _2, _3 if taken
        name: sensorsKitchenTemp
        payload: {...}            # JSON Schema, see "Payload mapping"
        description: <notes>
        x-whiteboard: {op_id: 15, x: 120, y: 80, w: 320, color: "#1971c2"}
operations:
  Sensor_A_send_sensors_kitchen_temp:
    action: send
    channel: {$ref: '#/channels/sensors_kitchen_temp'}
    messages: [{$ref: '#/channels/sensors_kitchen_temp/messages/sensorsKitchenTemp'}]
    tags: [{name: Sensor A}]
    x-device: Sensor A
    x-rate: every 10 s
    bindings: {mqtt: {qos: 1, retain: true, bindingVersion: 0.2.0}}
  Dashboard_receive_sensors_kitchen_temp:
    action: receive
    ...same channel and message...
    x-device: Dashboard
    bindings: {mqtt: {qos: 1, bindingVersion: 0.2.0}}
```

- **Operations:** each card becomes a `send` operation for its sender, plus a `receive` operation for each
  comma-separated receiver.
  - Operation ids are `<device>_<action>_<channel>`, with the same character rules and suffixes as channel ids.
  - The device is in `x-device` and also in `tags: [{name: <device>}]`, so AsyncAPI tools can filter by device.
- **QoS and retain:** these go in the standard MQTT operation binding.
- **Rate:** goes in `x-rate`. AsyncAPI has no standard field for it.
- **Wildcard topics:**
  - Each `+` level becomes a channel parameter (`sensors/{level2}/temp`, with
    `parameters: {level2: {description: "MQTT + wildcard"}}`).
  - A trailing `#` becomes `{rest}` with `description: "MQTT # wildcard (any number of levels)"`.
  - The original topic is kept in `x-mqtt-topic`.
- **Board metadata:** `x-whiteboard` keeps each card's position, width and color. Exporting and then importing
  restores the board layout.
- **Conflicts:** when several cards share a topic, every card is exported as its own message on that channel.
  Conflicts ([14](14-mqtt-message-card.md)) are listed in `info.description`, so they aren't lost. A
  per-device document lists only conflicts among the cards it includes.

### Payload mapping: typed notation ↔ JSON Schema
**Export (typed → schema).** Types map as listed in [14](14-mqtt-message-card.md); the structures map like
this:

| Typed | JSON Schema |
|---|---|
| object | `type: object`, `properties`, `required` = keys without `?` |
| `[T]` | `type: array`, `items: <T>` |
| `T[N]` (not char) | `type: array`, `items: <T>`, `minItems: N`, `maxItems: N` |
| `char[N]` | `type: string`, `maxLength: N` |
| union of literals | `enum: [...]` |
| `T \| null` | `<T>` schema with `null` added to `type` (`type: [string, "null"]`) |
| other unions | `oneOf: [...]` |
| constant | `const: <value>` |
| unknown type `foo` | `description: "type: foo"` (no constraints) |

| `int64`, `uint64` | `integer` with `format: int64` / `uint64` and a description about precision beyond 2^53 (no min/max) |

To keep import lossless, every generated schema except objects and `[T]` arrays (whose structure maps back
exactly) carries `x-type: <typed notation of this node, on one line>`, such as `x-type: uint8[6]`. That keeps
details JSON Schema loses: number spelling (`21.50`), escapes, and which unions were written how.

**Other payload kinds:**
- **JSON example payloads:** a schema is inferred from the values (number → `number`, integer → `integer`,
  and so on), marked `x-inferred-from-example: true`, and the payload is also added as
  `examples: [{payload: ...}]`. Import turns such a message back into a JSON example.
- **Text payloads:** exported as `contentType: text/plain`, `payload: {type: string}`, with the text as
  the example. A structured payload that doesn't parse (an unfinished edit) is exported the same way, so
  nothing is lost.
- **Empty payloads:** the message has no `payload`.

**Import (schema → typed).** The reverse mapping, in this order:
1. Use `x-type` when it is present.
2. Otherwise map known shapes back. An integer with exactly the range of a sized type becomes that type, so
   `minimum: 0, maximum: 255` gives `uint8`; any other integer becomes `int`, or `uint` when the minimum is
   0. Strings with `maxLength` N and no other constraints become `char[N]`. A number without
   `format: float` becomes `double`; a schema with no constraints at all becomes the unknown type `any`.
3. Anything the notation can't express falls back to the closest type and adds a warning to the import report.
   That includes `pattern`, `format: date-time`, `allOf`, and `$ref` to components (which are resolved first,
   up to 20 levels deep).
4. If the message has only examples and no schema, the first example becomes a JSON-example payload.

### Import: AsyncAPI → cards
Export menu → **Import AsyncAPI…** opens a file picker for `.yaml`, `.yml` or `.json`, of at most 1 MiB.
- **Parsing:** the file is read with js-yaml's safe `load`, which builds no custom types. Only `asyncapi: 3.x`
  is accepted. For 2.x the user sees "AsyncAPI 2.x isn't supported; convert it with
  `asyncapi convert`".
- **One card per message:**
  - **Topic:** the channel `address`. Parameters are turned back into `+` (or `#` for `rest`), or
    `x-mqtt-topic` is used when present.
  - **Sender:** the `x-device` of the `send` operation for that message, then its first tag, then
    `info.title`.
  - **Receiver:** all devices with `receive` operations, comma-separated. If there are none, `?`.
  - **QoS, retain and rate:** from the binding and `x-rate`.
  - **Notes:** from the message `description` or `summary`.
  - **Payload:** from the payload mapping above.
- **Layout:** cards with `x-whiteboard` go to their saved position, width and color. The rest are laid out in
  a grid, one column per sender, starting at the top-left of the current view, in the current color.
- **Clean-up:** values the card can't hold are cut to the card limits (with a warning), and control
  characters are removed. A topic that isn't valid MQTT skips that message, with a warning.
- **Duplicates:** a message whose topic and sender already exist on the board is skipped. The report counts the
  skipped ones.
- **Sending:** cards are sent as `mqtt` create ops, paced at 40 per second, well below the server cap of 100
  ops per second per connection. A progress bar shows the count.
- **Limits:** at most `ASYNCAPI_IMPORT_MAX` cards per import. A payload whose typed form is longer than the
  card limit is left empty, with a warning, and its notes say so.
- **Report:** when the import finishes, a dialog lists the cards created, the messages skipped, and each
  warning with its channel and message name.

## Limits / Numbers
| Constant | Value |
|---|---|
| Import file size | 1 MiB |
| `ASYNCAPI_IMPORT_MAX` | 500 cards |
| Import pace | 40 ops/s |
| `$ref` resolution depth | 20 |

## Edge cases
- **Channel ids that collide** after replacing characters: they get suffixes, and the export is still valid.
- **Devices with the same name in different case** (`Sensor A` and `sensor a`) stay separate devices, because
  ids are case-sensitive. The conflict check doesn't cover device names.
- **Import interrupted** by a disconnect or a closed tab: the cards already acked stay on the board. Importing
  again skips them, because of the duplicates rule.
- **Import that would exceed the board's object cap:** the server answers `board_full`, the import stops, and
  the report says how far it got.
- **Hostile files:** js-yaml's safe load doesn't run code. Cyclic `$ref`s stop at the depth limit, with a warning.
  A file is never sent to the server as-is; only the resulting cards are, through the normal validated ops.

## Testing
- **`asyncapi.js` (pure functions, Node `node --test`):**
  - Mapping every row of the type and structure tables, in both directions.
  - Round trip: typed → schema → typed gives the canonical text back.
  - Wildcard topics ↔ parameters.
  - Id escaping and collisions.
  - 2.x is rejected.
  - Cyclic `$ref`.
- **Fixture:** a hand-written AsyncAPI 3.0 file with two devices, a wildcard subscription and a `$ref` payload
  imports to the expected cards.
- **Validation of the export:** the exported YAML for a sample board is checked with the official AsyncAPI parser
  as a dev-only step (`npx @asyncapi/cli validate`, run manually and documented in [11](11-testing.md), not a
  runtime dependency). It has not been run yet: it downloads and runs a third-party CLI, so it waits for a
  person to run it.
- **e2e:**
  - export a board, import the file onto an empty board, and compare the cards field by field
  - import the fixture and check the report.

### Version
`info.version` comes from the board setting `asyncapi_version` (≤ 32 characters, one line), stored with the
board and sent in the snapshot. Anyone can change it in the export dialog; `clear` doesn't reset it. Empty
means `1.0.0`.

## Open questions
None.

Resolved (2026-12-05):
- Export is offered both board-wide and per device.
- `info.version` comes from a board setting, not the export date.
