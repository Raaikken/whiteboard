// AsyncAPI export and import (docs/design/15-asyncapi.md). Run with `just test-js`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  ImportError,
  buildAsyncApi,
  channelAddress,
  exportDevices,
  idFrom,
  parseAsyncApi,
  placeCards,
  schemaToTyped,
  topicFromAddress,
  typedToSchema,
  uniqueId,
} from "../../src/whiteboard/static/js/asyncapi.js";
import { formatPayload, linesToText, parseTyped, render } from "../../src/whiteboard/static/js/payload.js";
import { dump, load } from "../../src/whiteboard/static/vendor/js-yaml.mjs";

const schemaOf = (typed) => typedToSchema(parseTyped(typed));
const resolver = (doc = {}, warnings = []) => ({
  doc,
  resolve: (v) => [v, 0],
  warn: (where, message) => warnings.push(message),
});
/** Map a schema back without `x-type`, so the structural mapping is what's tested. */
function back(schema, warnings = []) {
  const strip = (v) =>
    Array.isArray(v)
      ? v.map(strip)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "x-type").map(([k, x]) => [k, strip(x)]))
        : v;
  return linesToText(render(schemaToTyped(strip(schema), resolver({}, warnings), "test")));
}

let nextId = 1;
const card = (extra = {}) => ({
  op_id: nextId++,
  x: 0,
  y: 0,
  w: 320,
  topic: "home/temp",
  qos: 1,
  retain: false,
  sender: "Sensor A",
  receiver: "Broker, Dashboard",
  rate: "",
  payload: "",
  notes: "",
  color: "#1971c2",
  ...extra,
});

describe("typed → JSON Schema", () => {
  test("types", () => {
    const { "x-type": _, ...int16 } = schemaOf("int16");
    assert.deepEqual(int16, { type: "integer", minimum: -32768, maximum: 32767 });
    assert.deepEqual(schemaOf("uint"), { type: "integer", minimum: 0, "x-type": "uint" });
    assert.equal(schemaOf("uint32").maximum, 4294967295);
    assert.equal(schemaOf("int64").format, "int64");
    assert.match(schemaOf("uint64").description, /2\^53/);
    assert.equal(schemaOf("float").format, "float");
    assert.equal(schemaOf("bool").type, "boolean");
    assert.deepEqual([schemaOf("char").minLength, schemaOf("char").maxLength], [1, 1]);
    assert.equal(schemaOf("bytes").contentEncoding, "base64");
    assert.deepEqual(schemaOf("tmestamp"), { description: "type: tmestamp", "x-type": "tmestamp" });
  });

  test("structures", () => {
    const s = schemaOf('{"t": int16, "rssi?": int8, "unit": "C"}');
    assert.equal(s.type, "object");
    assert.deepEqual(Object.keys(s.properties), ["t", "rssi", "unit"]);
    assert.deepEqual(s.required, ["t", "unit"]);
    assert.equal(s.properties.unit.const, "C");
    assert.deepEqual(schemaOf("[uint16]").items.type, "integer");
    const mac = schemaOf("uint8[6]");
    assert.deepEqual([mac.type, mac.minItems, mac.maxItems, mac.items.maximum], ["array", 6, 6, 255]);
    assert.deepEqual([schemaOf("char[16]").type, schemaOf("char[16]").maxLength], ["string", 16]);
    assert.deepEqual(schemaOf('"on" | "off" | 3').enum, ["on", "off", 3]);
    assert.deepEqual(schemaOf("string | null").type, ["string", "null"]);
    assert.equal(schemaOf('uint16 | "auto"').oneOf.length, 2);
    assert.deepEqual(schemaOf('{"a": [1, 2]}').properties.a.const, [1, 2]);
  });

  test("a key named __proto__ stays a property", () => {
    const s = schemaOf('{"__proto__": int8}');
    assert.ok(Object.hasOwn(s.properties, "__proto__"));
    assert.equal(Object.getPrototypeOf(s.properties), Object.prototype);
  });
});

describe("JSON Schema → typed", () => {
  test("structural mapping, without x-type", () => {
    for (const typed of [
      "int16",
      "uint8",
      "uint",
      "int",
      "int64",
      "float",
      "bool",
      "char",
      "char[16]",
      "uint8[6]",
      "[uint16]",
      "bytes",
      "string | null",
      '"on" | "off"',
      'uint16 | "auto"',
      '{\n  "t": int16,\n  "rssi?": int8,\n  "readings": [\n    {\n      "v": float\n    }\n  ]\n}',
    ]) {
      assert.equal(back(schemaOf(typed)), typed, typed);
    }
  });

  test("closest type, with warnings", () => {
    const warnings = [];
    assert.equal(back({ type: "string", format: "date-time" }, warnings), "string");
    assert.equal(back({ type: "integer", minimum: 1, maximum: 10 }, warnings), "uint");
    assert.equal(back({ type: "number" }, warnings), "double");
    assert.equal(back({}, warnings), "any");
    assert.equal(warnings.length, 3, warnings.join("\n"));
  });

  test("round trip gives the canonical text back", () => {
    const typed = `{"temp":"int16","unit":"C","humidity?":uint8,"state":"on"|"off"|"error","name":char[16],
      "mac":uint8[6],"samples":[uint16],"readings":[{"t":uint32,"v":float}],"error":string|null,
      "at":tmestamp,"really\\u003f":1,"pair":[1,2],"n":21.50}`;
    const doc = { schema: schemaOf(typed) };
    const r = resolver(doc);
    assert.equal(linesToText(render(schemaToTyped(doc.schema, r, "t"))), formatPayload(typed));
  });
});

describe("ids and topics", () => {
  test("escaping and collisions", () => {
    assert.equal(idFrom("sensors/kitchen/temp"), "sensors_kitchen_temp");
    assert.equal(idFrom("Sensor A"), "Sensor_A");
    const taken = new Set();
    assert.deepEqual(
      ["a/b", "a_b", "a+b"].map((t) => uniqueId(idFrom(t), taken)),
      ["a_b", "a_b_2", "a_b_3"],
    );
  });

  test("wildcards ↔ parameters", () => {
    assert.deepEqual(channelAddress("sensors/+/temp"), {
      address: "sensors/{level2}/temp",
      parameters: { level2: { description: "MQTT + wildcard" } },
    });
    assert.equal(channelAddress("home/#").address, "home/{rest}");
    assert.deepEqual(channelAddress("a/b"), { address: "a/b" });
    assert.equal(topicFromAddress("sensors/{room}/temp"), "sensors/+/temp");
    assert.equal(topicFromAddress("home/{rest}"), "home/#");
    assert.equal(topicFromAddress("{rest}/x"), "+/x");
  });
});

describe("export", () => {
  const cards = [
    card({ topic: "home/temp", payload: '{"t": int16, "unit": "C"}', rate: "every 10 s", retain: true, notes: "Kept." }),
    card({ topic: "home/temp", sender: "Sensor B", receiver: "Broker", qos: 0, payload: '{"t":int16,"unit":"C"}' }),
    card({ topic: "home/+/set", sender: "App", receiver: "Lights", payload: "ON" }),
    card({ topic: "home/json", sender: "App", receiver: "Sensor A", payload: '{"on": true, "level": 3}' }),
    card({ topic: "home/empty", sender: "Sensor A", receiver: "App" }),
  ];

  test("board-wide document", () => {
    const doc = buildAsyncApi("kitchen", cards, { version: "2.1.0" });
    assert.equal(doc.asyncapi, "3.0.0");
    assert.deepEqual([doc.info.title, doc.info.version], ["kitchen", "2.1.0"]);
    assert.match(doc.info.description, /home\/temp: QoS 1 vs 0, retain on vs off \(Sensor A vs Sensor B\)/);
    assert.deepEqual(Object.keys(doc.channels), ["home___set", "home_empty", "home_json", "home_temp"]);
    const temp = doc.channels.home_temp;
    assert.deepEqual(Object.keys(temp.messages), ["homeTemp", "homeTemp_2"]);
    assert.equal(temp.messages.homeTemp.description, "Kept.");
    assert.deepEqual(temp.messages.homeTemp["x-whiteboard"], { op_id: cards[0].op_id, x: 0, y: 0, w: 320, color: "#1971c2" });
    assert.equal(doc.channels.home___set["x-mqtt-topic"], "home/+/set");
    assert.equal(doc.channels.home___set.messages.homeSet.contentType, "text/plain");
    assert.deepEqual(doc.channels.home_json.messages.homeJson.examples, [{ payload: { on: true, level: 3 } }]);
    assert.equal(doc.channels.home_empty.messages.homeEmpty.payload, undefined);
    const send = doc.operations.Sensor_A_send_home_temp;
    assert.deepEqual(send.bindings.mqtt, { qos: 1, retain: true, bindingVersion: "0.2.0" });
    assert.equal(send["x-rate"], "every 10 s");
    assert.deepEqual(send.tags, [{ name: "Sensor A" }]);
    assert.deepEqual(send.messages, [{ $ref: "#/channels/home_temp/messages/homeTemp" }]);
    assert.deepEqual(doc.operations.Dashboard_receive_home_temp.bindings.mqtt, { qos: 1, bindingVersion: "0.2.0" });
    assert.ok(doc.operations.Broker_receive_home_temp_2, "second Broker receive gets a suffix");
  });

  test("default version", () => {
    assert.equal(buildAsyncApi("b", cards, { version: "  " }).info.version, "1.0.0");
  });

  test("per device", () => {
    assert.deepEqual(exportDevices(cards), ["App", "Broker", "Dashboard", "Lights", "Sensor A", "Sensor B"]);
    const doc = buildAsyncApi("kitchen", cards, { device: "Sensor A" });
    assert.equal(doc.info.title, "kitchen: Sensor A");
    assert.deepEqual(Object.keys(doc.operations).sort(), [
      "Sensor_A_receive_home_json",
      "Sensor_A_send_home_empty",
      "Sensor_A_send_home_temp",
    ]);
    assert.deepEqual(Object.keys(doc.channels), ["home_empty", "home_json", "home_temp"]);
    assert.doesNotMatch(doc.info.description, /Conflicts/, "Sensor B's card isn't part of Sensor A's view");
  });

  test("export → YAML → import gives the cards back", () => {
    const yaml = dump(buildAsyncApi("kitchen", cards), { noRefs: true });
    const { cards: imported, warnings } = parseAsyncApi(load(yaml));
    assert.deepEqual(warnings, []);
    const key = (c) => `${c.topic} ${c.sender}`;
    const byKey = new Map(imported.map((c) => [key(c), c]));
    assert.equal(imported.length, cards.length);
    for (const c of cards) {
      const got = byKey.get(key(c));
      assert.ok(got, key(c));
      const canon = (p) => formatPayload(p) ?? p;
      assert.deepEqual(
        [got.qos, got.retain, got.receiver, got.rate, canon(got.payload), got.notes, got.layout, got.w, got.color],
        [c.qos, c.retain, c.receiver, c.rate, canon(c.payload), c.notes, { x: c.x, y: c.y }, c.w, c.color],
        key(c),
      );
    }
  });
});

describe("import", () => {
  const fixture = load(readFileSync(new URL("fixtures/thermostat.asyncapi.yaml", import.meta.url), "utf8"));

  test("the fixture", () => {
    const { cards, warnings } = parseAsyncApi(fixture);
    const byTopic = Object.fromEntries(cards.map((c) => [c.topic, c]));
    assert.deepEqual(Object.keys(byTopic), ["home/+/temperature", "home/thermostat/setpoint", "home/#"]);
    const reading = byTopic["home/+/temperature"];
    assert.deepEqual(
      [reading.sender, reading.receiver, reading.qos, reading.retain, reading.rate, reading.notes],
      ["Room sensor", "Thermostat", 1, true, "every 30 s", "Room temperature in °C."],
    );
    assert.equal(reading.payload, '{\n  "t": int16,\n  "at": string,\n  "battery?": uint8\n}');
    const setpoint = byTopic["home/thermostat/setpoint"];
    assert.deepEqual([setpoint.sender, setpoint.receiver, setpoint.qos], ["Dial", "Thermostat", 2]);
    assert.equal(setpoint.payload, '{\n  "target": float,\n  "mode?": "heat" | "cool" | "off"\n}');
    assert.equal(setpoint.notes, "New target temperature, sent when someone turns the dial.");
    const any = byTopic["home/#"];
    assert.deepEqual([any.sender, any.receiver, any.payload], ["Thermostat", "Logger", "21.5"]);
    assert.deepEqual(
      warnings.map((w) => w.message),
      ['string format "date-time" can\'t be expressed; used string'],
    );
  });

  test("2.x and other documents are refused", () => {
    assert.throws(() => parseAsyncApi({ asyncapi: "2.6.0" }), (e) => e instanceof ImportError && /asyncapi convert/.test(e.message));
    assert.throws(() => parseAsyncApi({ openapi: "3.1.0" }), ImportError);
    assert.throws(() => parseAsyncApi("text"), ImportError);
  });

  test("cyclic $ref stops at the depth limit", () => {
    const doc = {
      asyncapi: "3.0.0",
      info: { title: "x", version: "1" },
      channels: { c: { address: "a/b", messages: { m: { payload: { $ref: "#/components/schemas/a" } } } } },
      components: { schemas: { a: { $ref: "#/components/schemas/b" }, b: { $ref: "#/components/schemas/a" } } },
    };
    const { cards, warnings } = parseAsyncApi(doc);
    assert.equal(cards[0].payload, "");
    assert.match(warnings[0].message, /deeper than 20/);
  });

  test("recursive schemas stop too", () => {
    const doc = {
      asyncapi: "3.0.0",
      info: { title: "x", version: "1" },
      channels: { c: { address: "t", messages: { m: { payload: { $ref: "#/components/schemas/node" } } } } },
      components: {
        schemas: { node: { type: "object", properties: { next: { $ref: "#/components/schemas/node" } } } },
      },
    };
    const { cards, warnings } = parseAsyncApi(doc);
    assert.ok(cards[0].payload.includes('"next?"'));
    assert.ok(warnings.some((w) => /deeper than 20/.test(w.message)));
  });

  test("invalid topics are skipped, long fields cut, huge payloads dropped", () => {
    const big = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field_${i}`, { type: "integer" }]));
    const doc = {
      asyncapi: "3.0.0",
      info: { title: "x", version: "1" },
      channels: {
        bad: { address: "a/#/b", messages: { m: {} } },
        big: { address: "big", messages: { m: { payload: { type: "object", properties: big }, description: "d" } } },
      },
      operations: { s: { action: "send", channel: { $ref: "#/channels/big" }, "x-device": "D".repeat(200) } },
    };
    const { cards, warnings } = parseAsyncApi(doc);
    assert.deepEqual(cards.map((c) => c.topic), ["big"]);
    assert.equal(cards[0].sender.length, 128);
    assert.equal(cards[0].payload, "");
    assert.match(cards[0].notes, /too large to import/);
    assert.equal(warnings.length, 3, JSON.stringify(warnings));
  });

  test("placement: saved layout, grid per sender, duplicates skipped", () => {
    const cards = [
      { topic: "a", sender: "S1", layout: { x: 500, y: 600 } },
      { topic: "b", sender: "S1" },
      { topic: "c", sender: "S1" },
      { topic: "d", sender: "S2" },
      { topic: "e", sender: "S2" },
      { topic: "d", sender: "S2" },
    ];
    const { place, skipped } = placeCards(cards, [{ topic: "e", sender: "S2" }], {
      origin: { x: 10, y: 20 },
      color: "#000000",
      heightOf: () => 100,
    });
    assert.equal(skipped, 2);
    assert.deepEqual(
      place.map((c) => [c.topic, c.x, c.y]),
      [
        ["a", 500, 600],
        ["b", 10, 20],
        ["c", 10, 144],
        ["d", 378, 20],
      ],
    );
    assert.equal(place[1].color, "#000000");
  });
});
