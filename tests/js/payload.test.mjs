// Typed payload notation and MQTT card model (docs/design/14-mqtt-message-card.md).
// Run with `just test-js` (node --test).

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  analyzePayload,
  canonicalPayload,
  formatPayload,
  parseTyped,
  payloadStatus,
} from "../../src/whiteboard/static/js/payload.js";
import {
  deviceNames,
  differences,
  findConflicts,
  isPattern,
  mqttMarkdown,
  topicError,
} from "../../src/whiteboard/static/js/mqtt-model.js";

const kind = (text) => analyzePayload(text).kind;

describe("classification", () => {
  test("empty, text, JSON, typed, invalid", () => {
    assert.equal(kind(""), "empty");
    assert.equal(kind("  \n "), "empty");
    assert.equal(kind("ON"), "text");
    assert.equal(kind("21.5"), "text");
    assert.equal(kind('"hello"'), "text");
    assert.equal(kind("binary: 6 bytes, little endian"), "text");
    assert.equal(kind('{"t": 21.5, "unit": "C"}'), "json");
    assert.equal(kind("[1, 2, 3]"), "json");
    assert.equal(kind('{"t": int16}'), "typed");
    assert.equal(kind('{"t": "int16"}'), "typed"); // quoted type names count
    assert.equal(kind("float"), "typed"); // a bare type is a typed payload
    assert.equal(kind('"on" | "off"'), "typed");
    assert.equal(kind('{"rssi?": -60}'), "typed"); // optional keys are notation
    assert.equal(kind('{"t": 21.5,}'), "invalid");
    assert.equal(kind("[int16"), "invalid");
  });

  test("errors carry the position", () => {
    const a = analyzePayload('{\n  "t": int16\n  "u": char\n}');
    assert.equal(a.kind, "invalid");
    assert.deepEqual([a.error.line, a.error.col], [3, 3]);
    assert.equal(payloadStatus(a), 'invalid: expected "," or "}" at 3:3');
  });
});

describe("notation", () => {
  test("every addition to JSON", () => {
    const ast = parseTyped(`{
      "temp": int16, "unit": "C", "humidity?": uint8, "state": "on" | "off" | "error",
      "name": char[16], "mac": uint8[6], "samples": [uint16],
      "readings": [{"t": uint32, "v": float}], "error": string | null
    }`);
    const [temp, unit, humidity, state, name, mac, samples, readings, error] = ast.entries;
    assert.deepEqual(temp.value, { t: "type", name: "int16" });
    assert.deepEqual(unit.value, { t: "string", raw: "C" });
    assert.equal(humidity.key, "humidity");
    assert.equal(humidity.optional, true);
    assert.equal(state.value.t, "union");
    assert.deepEqual(name.value, { t: "type", name: "char", size: 16 });
    assert.deepEqual(mac.value, { t: "type", name: "uint8", size: 6 });
    assert.equal(samples.value.t, "array");
    assert.equal(readings.value.items[0].t, "object");
    assert.deepEqual(
      error.value.alts.map((a) => a.t),
      ["type", "literal"],
    );
  });

  test("fixed sizes are bounded", () => {
    assert.equal(kind('{"a": uint8[0]}'), "invalid");
    assert.equal(kind('{"a": uint8[65536]}'), "invalid");
    assert.equal(kind('{"a": uint8[65535]}'), "typed");
    assert.equal(kind('{"a": "uint8[6]"}'), "typed");
  });

  test("escaped type names are constants, escaped ? isn't optional", () => {
    const ast = parseTyped('{"t": "\\u0069nt16", "really\\u003f": 1}');
    assert.deepEqual(ast.entries[0].value, { t: "string", raw: "\\u0069nt16" });
    assert.equal(ast.entries[1].optional, false);
    assert.equal(kind('{"t": "\\u0069nt16"}'), "json");
  });

  test("unknown types are allowed and reported", () => {
    const a = analyzePayload('{"at": tmestamp, "v": float, "w": tmestamp}');
    assert.equal(a.kind, "typed");
    assert.deepEqual(a.facts.unknown, ["tmestamp"]);
    assert.equal(payloadStatus(a), "typed (3 fields), 1 unknown type: tmestamp");
    assert.ok(a.lines.flat().some(([cls, t]) => cls === "unknown" && t === "tmestamp"));
  });

  test("true, false and null keep their JSON meaning", () => {
    const a = analyzePayload('{"a": true, "b": null}');
    assert.equal(a.kind, "json");
  });
});

describe("format", () => {
  const typed = '{"temp":"int16","unit":"C","humidity?":uint8,"state":"on"|"off","samples":[uint16],"readings":[{"t":uint32}]}';

  test("canonical form", () => {
    assert.equal(
      formatPayload(typed),
      [
        "{",
        '  "temp": int16,',
        '  "unit": "C",',
        '  "humidity?": uint8,',
        '  "state": "on" | "off",',
        '  "samples": [uint16],',
        '  "readings": [',
        "    {",
        '      "t": uint32',
        "    }",
        "  ]",
        "}",
      ].join("\n"),
    );
  });

  test("idempotent and keeps key order", () => {
    const once = formatPayload(typed);
    assert.equal(formatPayload(once), once);
    assert.equal(formatPayload('{"z": 1, "a": 2}'), '{\n  "z": 1,\n  "a": 2\n}');
  });

  test("plain JSON round-trips through JSON.parse", () => {
    for (const json of [
      '{"t": 21.50, "unit": "\\u00b0C", "list": [1, 2.5e3, -0], "nested": {"a": [], "b": {}}}',
      "[true, false, null]",
      '[{"a": 1}, {"b": [1, [2, 3]]}]',
    ]) {
      assert.deepEqual(JSON.parse(formatPayload(json)), JSON.parse(json), json);
    }
  });

  test("text and invalid payloads have no canonical form", () => {
    assert.equal(formatPayload("ON"), null);
    assert.equal(formatPayload("{oops"), null);
  });
});

describe("topics", () => {
  test("broker rules", () => {
    for (const ok of ["a", "a//b", "/x", "sensors/+/temp", "#", "a/#", "$SYS/load"]) {
      assert.equal(topicError(ok), null, ok);
    }
    assert.match(topicError("sensors/t+"), /level 2/);
    assert.match(topicError("a/#/b"), /last level/);
    assert.ok(topicError(" a"));
    assert.ok(topicError(""));
    assert.ok(topicError("a\u0000b"));
    assert.ok(topicError("x".repeat(257)));
  });

  test("patterns", () => {
    assert.equal(isPattern("sensors/+/temp"), true);
    assert.equal(isPattern("sensors/#"), true);
    assert.equal(isPattern("sensors/kitchen/temp"), false);
  });

  test("device names include each receiver", () => {
    const cards = [
      { sender: "Sensor A", receiver: "Broker, Dashboard" },
      { sender: "Dashboard", receiver: "Logger" },
    ];
    assert.deepEqual(deviceNames(cards), ["Broker", "Dashboard", "Logger", "Sensor A"]);
  });
});

describe("conflicts", () => {
  const card = (op_id, extra = {}) => ({
    op_id,
    topic: "home/temp",
    qos: 1,
    retain: false,
    sender: "S",
    receiver: "B",
    rate: "",
    payload: '{"t": int16}',
    notes: "",
    ...extra,
  });

  test("whitespace and quoting don't count", () => {
    assert.deepEqual(differences(card(1), card(2, { payload: '{ "t" : "int16" }' })), []);
  });

  test("QoS, retain and payload differences", () => {
    const diffs = differences(card(1), card(2, { qos: 0, retain: true, payload: '{"t": int32}' }));
    assert.deepEqual(diffs, ["QoS 1 vs 0", "retain off vs on", "payload differs"]);
  });

  test("empty payloads and typed vs example don't conflict", () => {
    assert.deepEqual(differences(card(1), card(2, { payload: "" })), []);
    assert.deepEqual(differences(card(1), card(2, { payload: '{"t": 21}' })), []);
  });

  test("only exact topics, never patterns", () => {
    const conflicts = findConflicts([
      card(1),
      card(2, { qos: 0 }),
      card(3, { topic: "home/+", qos: 2 }),
      card(4, { topic: "home/+", qos: 0 }),
      card(5, { topic: "other" }),
    ]);
    assert.deepEqual([...conflicts.keys()].sort(), [1, 2]);
    assert.deepEqual(conflicts.get(1), [{ op_id: 2, diffs: ["QoS 1 vs 0"] }]);
  });
});

describe("markdown", () => {
  test("table, sections and conflicts", () => {
    const md = mqttMarkdown("kitchen", [
      { op_id: 2, topic: "home/temp", qos: 1, retain: true, sender: "Sensor A", receiver: "Broker | DB", rate: "every 10 s", payload: '{"t":int16}', notes: "Retained." },
      { op_id: 1, topic: "home/temp", qos: 0, retain: true, sender: "Sensor B", receiver: "Broker", rate: "", payload: "", notes: "" },
      { op_id: 3, topic: "home/cmd", qos: 2, retain: false, sender: "App", receiver: "Relay", rate: "", payload: '{"on": true}', notes: "" },
    ]);
    assert.match(md, /^# MQTT messages: kitchen/);
    assert.match(md, /\| `home\/cmd` \| 2 \| no \| App \| Relay \|  \|/);
    assert.match(md, /Broker \\\| DB/);
    assert.ok(md.indexOf("home/cmd") < md.indexOf("home/temp"), "sorted by topic");
    assert.match(md, /```\n\{\n {2}"t": int16\n\}\n```/);
    assert.match(md, /```json\n\{\n {2}"on": true\n\}\n```/);
    assert.match(md, /\*\(no payload\)\*/);
    assert.match(md, /## Conflicts\n\n- `home\/temp`: QoS 1 vs 0 \(Sensor A vs Sensor B\)/);
  });

  test("an empty board", () => {
    assert.match(mqttMarkdown("b", []), /No MQTT messages/);
  });
});

test("canonical payload of text is trimmed", () => {
  assert.deepEqual(canonicalPayload("  ON \n"), { kind: "text", text: "ON" });
});
