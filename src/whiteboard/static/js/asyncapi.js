// AsyncAPI 3.0 export and import of MQTT cards (docs/design/15-asyncapi.md). Pure functions over plain
// objects: YAML is read and written by the caller (static/vendor/js-yaml.mjs). Tested under Node.

import {
  MQTT_DEVICE_MAX,
  MQTT_NOTES_MAX,
  MQTT_PAYLOAD_MAX,
  MQTT_RATE_MAX,
  MQTT_W_DEFAULT,
  MQTT_W_MAX,
  MQTT_W_MIN,
  findConflicts,
  topicError,
} from "./mqtt-model.js";
import { analyzePayload, formatPayload, linesToText, parseTyped, render } from "./payload.js";

export const ASYNCAPI_VERSION = "3.0.0";
export const DEFAULT_SPEC_VERSION = "1.0.0";
export const ASYNCAPI_IMPORT_MAX = 500;
export const IMPORT_FILE_MAX = 1024 * 1024;
export const REF_DEPTH_MAX = 20;
const COORD_LIMIT = 900_000; // well inside the server's ±1 000 000, leaving room for the card itself
const MQTT_BINDING_VERSION = "0.2.0";

// ---------------------------------------------------------------- helpers

/** Set an own property, even one named "__proto__". */
function put(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  return obj;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (obj, key) => (isObject(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined);

/** An id: every character outside [A-Za-z0-9_] becomes "_". */
export function idFrom(text) {
  return text.replace(/[^A-Za-z0-9_]/g, "_") || "_";
}

/** `base`, or `base_2`, `base_3`… if taken; records the result in `taken`. */
export function uniqueId(base, taken) {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
  taken.add(id);
  return id;
}

/** sensors/kitchen/temp → sensorsKitchenTemp */
function camelId(text) {
  const words = text.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!words.length) return "message";
  const id = words.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w[0].toLowerCase() + w.slice(1))).join("");
  return /^[0-9]/.test(id) ? `m${id}` : id;
}

export function receivers(card) {
  return card.receiver
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
}

const decode = (raw) => JSON.parse(`"${raw}"`);
/** A key's raw (escaped) form; a trailing "?" is escaped so it isn't read as optional. */
function encodeKey(key) {
  const raw = JSON.stringify(key).slice(1, -1);
  return raw.endsWith("?") ? `${raw.slice(0, -1)}\\u003f` : raw;
}

/** Typed notation of one node, on one line (`x-type`). */
function oneLine(node) {
  return linesToText(render(node))
    .split("\n")
    .map((l) => l.trim())
    .join(" ")
    .replace(/([[{]) /g, "$1")
    .replace(/ ([\]}])/g, "$1");
}

function containsType(node) {
  switch (node.t) {
    case "type":
    case "union":
      return true;
    case "object":
      return node.entries.some((e) => e.optional || containsType(e.value));
    case "array":
      return node.items.some(containsType);
    default:
      return false;
  }
}

/** The JSON value of a node without types. */
function jsonValue(node) {
  switch (node.t) {
    case "string":
      return decode(node.raw);
    case "number":
      return Number(node.raw);
    case "literal":
      return JSON.parse(node.raw);
    case "array":
      return node.items.map(jsonValue);
    case "object": {
      const out = {};
      for (const e of node.entries) put(out, decode(e.key), jsonValue(e.value));
      return out;
    }
    default:
      throw new Error(`no JSON value for ${node.t}`);
  }
}

/** A typed-notation node for a JSON value. */
function jsonToNode(value) {
  if (value === null || typeof value === "boolean") return { t: "literal", raw: String(value) };
  if (typeof value === "number") return { t: "number", raw: String(value) };
  if (typeof value === "string") return { t: "string", raw: JSON.stringify(value).slice(1, -1) };
  if (Array.isArray(value)) return { t: "array", items: value.map(jsonToNode) };
  return {
    t: "object",
    entries: Object.entries(value).map(([k, v]) => ({ key: encodeKey(k), optional: false, value: jsonToNode(v) })),
  };
}

// ---------------------------------------------------------------- typed → JSON Schema

const INT_RANGES = {
  int8: [-128, 127],
  int16: [-32768, 32767],
  int32: [-2147483648, 2147483647],
  uint8: [0, 255],
  uint16: [0, 65535],
  uint32: [0, 4294967295],
};

function typeSchema(name) {
  if (name in INT_RANGES) {
    const [minimum, maximum] = INT_RANGES[name];
    return { type: "integer", minimum, maximum, ...(name === "int32" && { format: "int32" }) };
  }
  switch (name) {
    case "int":
      return { type: "integer" };
    case "uint":
      return { type: "integer", minimum: 0 };
    case "int64":
      return { type: "integer", format: "int64", description: "int64: values beyond ±2^53 lose precision as JSON numbers" };
    case "uint64":
      return { type: "integer", minimum: 0, format: "uint64", description: "uint64: values above 2^53 lose precision as JSON numbers" };
    case "float":
      return { type: "number", format: "float" };
    case "double":
      return { type: "number", format: "double" };
    case "bool":
      return { type: "boolean" };
    case "char":
      return { type: "string", minLength: 1, maxLength: 1 };
    case "string":
      return { type: "string" };
    case "bytes":
      return { type: "string", contentEncoding: "base64" };
    default:
      return { description: `type: ${name}` };
  }
}

/** JSON Schema for a typed-notation node. Leaves and unions carry `x-type` so import is lossless. */
export function typedToSchema(node) {
  switch (node.t) {
    case "object": {
      const properties = {};
      const required = [];
      for (const e of node.entries) {
        const name = decode(e.key);
        put(properties, name, typedToSchema(e.value));
        if (!e.optional) required.push(name);
      }
      return { type: "object", properties, ...(required.length && { required }) };
    }
    case "array":
      if (node.items.length === 1 && containsType(node.items[0])) {
        return { type: "array", items: typedToSchema(node.items[0]) };
      }
      return { const: jsonValue(node), "x-type": oneLine(node) };
    case "type": {
      let schema;
      if (node.size && node.name === "char") schema = { type: "string", maxLength: node.size };
      else if (node.size) {
        schema = { type: "array", items: typeSchema(node.name), minItems: node.size, maxItems: node.size };
      } else schema = typeSchema(node.name);
      return { ...schema, "x-type": oneLine(node) };
    }
    case "union": {
      const literal = (a) => a.t === "string" || a.t === "number" || a.t === "literal";
      const xType = oneLine(node);
      if (node.alts.every(literal)) return { enum: node.alts.map(jsonValue), "x-type": xType };
      const isNull = (a) => a.t === "literal" && a.raw === "null";
      const rest = node.alts.filter((a) => !isNull(a));
      if (rest.length === 1 && node.alts.length === 2) {
        const schema = typedToSchema(rest[0]);
        if (typeof schema.type === "string") return { ...schema, type: [schema.type, "null"], "x-type": xType };
      }
      return { oneOf: node.alts.map(typedToSchema), "x-type": xType };
    }
    default:
      return { const: jsonValue(node), "x-type": oneLine(node) };
  }
}

/** A schema inferred from a JSON example value. */
export function inferSchema(value) {
  if (value === null) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "number") return { type: Number.isInteger(value) ? "integer" : "number" };
  if (typeof value === "string") return { type: "string" };
  if (Array.isArray(value)) return value.length ? { type: "array", items: inferSchema(value[0]) } : { type: "array" };
  const properties = {};
  for (const [k, v] of Object.entries(value)) put(properties, k, inferSchema(v));
  const required = Object.keys(value);
  return { type: "object", properties, ...(required.length && { required }) };
}

// ---------------------------------------------------------------- JSON Schema → typed

class Resolver {
  constructor(doc, warn) {
    this.doc = doc;
    this.warn = warn;
  }

  /** Follow `$ref`s (local JSON pointers only). Returns [value, refsFollowed] or [undefined, n] on failure. */
  resolve(value, where, depth = 0) {
    let n = 0;
    while (isObject(value) && typeof value.$ref === "string") {
      if (depth + n >= REF_DEPTH_MAX) {
        this.warn(where, `$ref nesting deeper than ${REF_DEPTH_MAX}; stopped (cyclic?)`);
        return [undefined, n];
      }
      const ref = value.$ref;
      if (!ref.startsWith("#")) {
        this.warn(where, `external $ref ${ref} isn't followed`);
        return [undefined, n];
      }
      value = this.pointer(ref);
      n++;
      if (value === undefined) {
        this.warn(where, `$ref ${ref} points nowhere`);
        return [undefined, n];
      }
    }
    return [value, n];
  }

  pointer(ref) {
    let value = this.doc;
    const path = ref.slice(1);
    if (!path) return value;
    if (!path.startsWith("/")) return undefined;
    for (const part of path.slice(1).split("/")) {
      const key = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
      if (Array.isArray(value) && /^\d+$/.test(key)) value = value[Number(key)];
      else value = own(value, key);
      if (value === undefined) return undefined;
    }
    return value;
  }
}

const ANY = { t: "type", name: "any" };

/** Typed-notation node for a JSON Schema (docs/design/15 "Import"). */
export function schemaToTyped(schema, resolver, where, depth = 0) {
  const [s, followed] = resolver.resolve(schema, where, depth);
  depth += followed;
  if (s === undefined) return ANY;
  if (s === true || (isObject(s) && Object.keys(s).length === 0)) {
    resolver.warn(where, "a schema without constraints became the type any");
    return ANY;
  }
  if (!isObject(s)) {
    resolver.warn(where, "a schema that isn't an object became the type any");
    return ANY;
  }
  const xType = own(s, "x-type");
  if (typeof xType === "string") {
    try {
      return parseTyped(xType);
    } catch {
      resolver.warn(where, `ignored x-type that isn't valid notation: ${xType}`);
    }
  }
  const sub = (child, key) => schemaToTyped(child, resolver, `${where} › ${key}`, depth);
  if (Object.hasOwn(s, "const")) return jsonToNode(s.const);
  if (Array.isArray(s.enum) && s.enum.length) {
    const alts = s.enum.map(jsonToNode);
    return alts.length === 1 ? alts[0] : { t: "union", alts };
  }
  for (const key of ["oneOf", "anyOf"]) {
    if (Array.isArray(s[key]) && s[key].length) {
      return union(s[key].map((alt, i) => sub(alt, `${key}[${i}]`)));
    }
  }
  if (Array.isArray(s.allOf) && s.allOf.length) return mergeAllOf(s, resolver, where, depth);
  if (Array.isArray(s.type)) {
    const types = s.type.filter((t) => t !== "null");
    const nodes = types.map((t) => schemaToTyped({ ...s, type: t }, resolver, where, depth));
    if (types.length !== s.type.length) nodes.push({ t: "literal", raw: "null" });
    return union(nodes);
  }
  const type = s.type ?? (isObject(s.properties) ? "object" : s.items !== undefined ? "array" : undefined);
  switch (type) {
    case "object": {
      const required = new Set(Array.isArray(s.required) ? s.required : []);
      const entries = Object.entries(isObject(s.properties) ? s.properties : {}).map(([name, child]) => ({
        key: encodeKey(name),
        optional: !required.has(name),
        value: sub(child, name),
      }));
      return { t: "object", entries };
    }
    case "array": {
      let items = s.items;
      if (Array.isArray(items) || Array.isArray(s.prefixItems)) {
        resolver.warn(where, "tuple arrays aren't supported; used the first item's schema");
        items = (Array.isArray(items) ? items : s.prefixItems)[0];
      }
      const item = items === undefined ? ANY : sub(items, "items");
      const n = s.minItems;
      if (Number.isInteger(n) && n === s.maxItems && n >= 1 && n <= 65535 && item.t === "type" && !item.size) {
        return { ...item, size: n };
      }
      return { t: "array", items: [item] };
    }
    case "integer":
      return integerType(s, resolver, where);
    case "number":
      return { t: "type", name: s.format === "float" ? "float" : "double" };
    case "boolean":
      return { t: "type", name: "bool" };
    case "null":
      return { t: "literal", raw: "null" };
    case "string":
      return stringType(s, resolver, where);
    default: {
      const m = /^type: ([A-Za-z_][A-Za-z0-9_]*)$/.exec(s.description ?? "");
      if (m) return { t: "type", name: m[1] };
      resolver.warn(where, "a schema without a type became the type any");
      return ANY;
    }
  }
}

function union(nodes) {
  const alts = nodes.flatMap((n) => (n.t === "union" ? n.alts : [n]));
  return alts.length === 1 ? alts[0] : { t: "union", alts };
}

function integerType(s, resolver, where) {
  const { minimum: min, maximum: max } = s;
  for (const [name, [lo, hi]] of Object.entries(INT_RANGES)) {
    if (min === lo && max === hi) return { t: "type", name };
  }
  if (s.format === "int64" || s.format === "int32") return { t: "type", name: s.format };
  if (s.format === "uint64") return { t: "type", name: "uint64" };
  if ((max !== undefined && typeof max === "number") || (min !== undefined && min !== 0)) {
    resolver.warn(where, `integer range ${min ?? "…"}–${max ?? "…"} isn't a sized type; used ${min >= 0 ? "uint" : "int"}`);
  }
  return { t: "type", name: typeof min === "number" && min >= 0 ? "uint" : "int" };
}

function stringType(s, resolver, where) {
  if (s.contentEncoding === "base64") return { t: "type", name: "bytes" };
  for (const key of ["pattern", "format"]) {
    if (s[key] !== undefined) resolver.warn(where, `string ${key} ${JSON.stringify(s[key])} can't be expressed; used string`);
  }
  if (s.pattern === undefined && s.format === undefined && Number.isInteger(s.maxLength)) {
    if (s.maxLength === 1 && s.minLength === 1) return { t: "type", name: "char" };
    if (s.maxLength >= 1 && s.maxLength <= 65535 && (s.minLength ?? 0) === 0) {
      return { t: "type", name: "char", size: s.maxLength };
    }
  }
  return { t: "type", name: "string" };
}

function mergeAllOf(s, resolver, where, depth) {
  resolver.warn(where, "allOf was merged into one schema");
  const merged = { type: "object", properties: {}, required: [] };
  const parts = [s, ...s.allOf];
  for (const part of parts) {
    const [p] = part === s ? [{ ...s, allOf: undefined }] : resolver.resolve(part, where, depth);
    if (!isObject(p)) continue;
    if (isObject(p.properties)) for (const [k, v] of Object.entries(p.properties)) put(merged.properties, k, v);
    if (Array.isArray(p.required)) merged.required.push(...p.required);
  }
  if (!Object.keys(merged.properties).length) {
    const [first] = resolver.resolve(s.allOf[0], where, depth);
    return first === undefined ? ANY : schemaToTyped(first, resolver, where, depth + 1);
  }
  return schemaToTyped(merged, resolver, where, depth);
}

// ---------------------------------------------------------------- export: cards → AsyncAPI

/** Payload, content type and examples of a card's message. */
function messagePayload(card) {
  const a = analyzePayload(card.payload);
  switch (a.kind) {
    case "empty":
      return {};
    case "typed":
      return { payload: typedToSchema(a.ast) };
    case "json": {
      const value = JSON.parse(linesToText(a.lines));
      return { payload: { ...inferSchema(value), "x-inferred-from-example": true }, examples: [{ payload: value }] };
    }
    default: // text, or a structured payload that doesn't parse: kept as text
      return { contentType: "text/plain", payload: { type: "string" }, examples: [{ payload: card.payload }] };
  }
}

/** Topic → channel address and parameters: `+` → {levelN}, a trailing `#` → {rest}. */
export function channelAddress(topic) {
  const parameters = {};
  const levels = topic.split("/").map((level, i, all) => {
    if (level === "+") {
      parameters[`level${i + 1}`] = { description: "MQTT + wildcard" };
      return `{level${i + 1}}`;
    }
    if (level === "#" && i === all.length - 1) {
      parameters.rest = { description: "MQTT # wildcard (any number of levels)" };
      return "{rest}";
    }
    return level;
  });
  return Object.keys(parameters).length ? { address: levels.join("/"), parameters } : { address: topic };
}

/**
 * The AsyncAPI document for `cards` (an object, ready for YAML). With `device`, only that device's
 * operations and the channels they use (one document per application).
 */
export function buildAsyncApi(boardId, cards, { version = "", device = null } = {}) {
  const sorted = [...cards].sort((a, b) => a.topic.localeCompare(b.topic) || a.op_id - b.op_id);
  const involved = (c) => !device || c.sender === device || receivers(c).includes(device);
  const selected = sorted.filter(involved);

  const channels = {};
  const operations = {};
  const channelIds = new Set();
  const messageIds = new Set();
  const operationIds = new Set();
  const channelOf = new Map(); // topic → channel id
  for (const card of selected) {
    if (!channelOf.has(card.topic)) {
      const id = uniqueId(idFrom(card.topic), channelIds);
      channelOf.set(card.topic, id);
      const { address, parameters } = channelAddress(card.topic);
      channels[id] = { address, messages: {}, ...(parameters && { parameters, "x-mqtt-topic": card.topic }) };
    }
    const channelId = channelOf.get(card.topic);
    const messageId = uniqueId(camelId(card.topic), messageIds);
    channels[channelId].messages[messageId] = {
      name: messageId,
      ...messagePayload(card),
      ...(card.notes.trim() && { description: card.notes.trim() }),
      "x-whiteboard": { op_id: card.op_id, x: card.x, y: card.y, w: card.w, color: card.color },
    };
    const refs = {
      channel: { $ref: `#/channels/${channelId}` },
      messages: [{ $ref: `#/channels/${channelId}/messages/${messageId}` }],
    };
    const operation = (who, action) => {
      const id = uniqueId(`${idFrom(who)}_${action}_${channelId}`, operationIds);
      const mqtt = { qos: card.qos, ...(action === "send" && { retain: card.retain }), bindingVersion: MQTT_BINDING_VERSION };
      operations[id] = {
        action,
        ...refs,
        tags: [{ name: who }],
        "x-device": who,
        ...(action === "send" && card.rate && { "x-rate": card.rate }),
        bindings: { mqtt },
      };
    };
    if (!device || card.sender === device) operation(card.sender, "send");
    for (const r of receivers(card)) if (!device || r === device) operation(r, "receive");
  }

  const info = { title: device ? `${boardId}: ${device}` : boardId, version: version.trim() || DEFAULT_SPEC_VERSION };
  const conflicts = conflictLines(selected);
  info.description = [
    `MQTT messages from whiteboard board ${boardId}${device ? `, as seen by ${device}` : ""}.`,
    ...(conflicts.length ? ["", "Conflicts (cards on the same topic that disagree):", ...conflicts] : []),
  ].join("\n");
  return { asyncapi: ASYNCAPI_VERSION, info, defaultContentType: "application/json", channels, operations };
}

function conflictLines(cards) {
  const lines = [];
  const seen = new Set();
  const byId = new Map(cards.map((c) => [c.op_id, c]));
  for (const [id, list] of findConflicts(cards)) {
    for (const { op_id, diffs } of list) {
      const key = [id, op_id].sort((x, y) => x - y).join("-");
      if (seen.has(key)) continue;
      seen.add(key);
      const [a, b] = [byId.get(id), byId.get(op_id)];
      lines.push(`- ${a.topic}: ${diffs.join(", ")} (${a.sender} vs ${b.sender})`);
    }
  }
  return lines;
}

/** Devices that send or receive on any card, sorted (for per-device export). */
export function exportDevices(cards) {
  const names = new Set();
  for (const c of cards) {
    names.add(c.sender);
    for (const r of receivers(c)) names.add(r);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------- import: AsyncAPI → cards

export class ImportError extends Error {}

function clip(text, max, what, where, warn) {
  if (text.length <= max) return text;
  warn(where, `${what} was cut to ${max} characters`);
  return text.slice(0, max);
}

/** Channel address → MQTT topic: parameters become `+`, or `#` for a trailing {rest}. */
export function topicFromAddress(address) {
  const levels = address.split("/");
  return levels
    .map((level, i) => {
      if (!/^\{[^{}]+\}$/.test(level)) return level;
      return level === "{rest}" && i === levels.length - 1 ? "#" : "+";
    })
    .join("/");
}

/**
 * Read an AsyncAPI 3 document (already parsed from YAML or JSON) into card fields.
 * Returns {cards: [{topic, qos, retain, sender, receiver, rate, payload, notes, layout?}], warnings}.
 * Throws ImportError when the document can't be imported at all.
 */
export function parseAsyncApi(doc) {
  if (!isObject(doc) || typeof doc.asyncapi !== "string") {
    throw new ImportError("This isn't an AsyncAPI document (no asyncapi version).");
  }
  if (/^2\./.test(doc.asyncapi)) {
    throw new ImportError("AsyncAPI 2.x isn't supported; convert it with `asyncapi convert`.");
  }
  if (!/^3\./.test(doc.asyncapi)) throw new ImportError(`AsyncAPI ${doc.asyncapi} isn't supported; use 3.x.`);
  const warnings = [];
  const warn = (where, message) => warnings.push({ where, message });
  const resolver = new Resolver(doc, warn);
  const title = typeof own(doc.info, "title") === "string" && doc.info.title.trim() ? doc.info.title.trim() : "?";
  const defaultContentType = typeof doc.defaultContentType === "string" ? doc.defaultContentType : "application/json";

  // Every message, keyed by its resolved object, with the channel it belongs to.
  const messages = new Map(); // message object → {channel, channelId, name, senders: [], receivers: []}
  const channels = isObject(doc.channels) ? doc.channels : {};
  for (const [channelId, rawChannel] of Object.entries(channels)) {
    const [channel] = resolver.resolve(rawChannel, `channel ${channelId}`);
    if (!isObject(channel)) continue;
    for (const [name, rawMessage] of Object.entries(isObject(channel.messages) ? channel.messages : {})) {
      const [message] = resolver.resolve(rawMessage, `${channelId}/${name}`);
      if (isObject(message) && !messages.has(message)) {
        messages.set(message, { channel, channelId, name, senders: [], receivers: [] });
      }
    }
  }
  const operations = isObject(doc.operations) ? doc.operations : {};
  for (const [opId, rawOp] of Object.entries(operations)) {
    const [op] = resolver.resolve(rawOp, `operation ${opId}`);
    if (!isObject(op) || (op.action !== "send" && op.action !== "receive")) continue;
    const [channel] = resolver.resolve(op.channel, `operation ${opId}`);
    let refs = Array.isArray(op.messages) ? op.messages : null;
    if (!refs) refs = isObject(channel) && isObject(channel.messages) ? Object.values(channel.messages) : [];
    const tag = Array.isArray(op.tags) && isObject(op.tags[0]) && typeof op.tags[0].name === "string" ? op.tags[0].name : null;
    const who = typeof op["x-device"] === "string" ? op["x-device"] : tag;
    const binding = own(own(op.bindings, "mqtt"), "qos") !== undefined ? op.bindings.mqtt : {};
    for (const ref of refs) {
      const [message] = resolver.resolve(ref, `operation ${opId}`);
      const entry = messages.get(message);
      if (!entry) continue;
      const side = { who, binding, rate: typeof op["x-rate"] === "string" ? op["x-rate"] : "" };
      (op.action === "send" ? entry.senders : entry.receivers).push(side);
    }
  }

  const cards = [];
  for (const [message, entry] of messages) {
    const where = `${entry.channelId}/${entry.name}`;
    const card = messageToCard(message, entry, { title, defaultContentType, resolver, warn, where });
    if (card) cards.push(card);
  }
  if (cards.length > ASYNCAPI_IMPORT_MAX) {
    warn("document", `only the first ${ASYNCAPI_IMPORT_MAX} of ${cards.length} messages are imported`);
    cards.length = ASYNCAPI_IMPORT_MAX;
  }
  return { cards, warnings };
}

function messageToCard(message, entry, { title, defaultContentType, resolver, warn, where }) {
  const { channel } = entry;
  let topic = own(channel, "x-mqtt-topic");
  if (typeof topic !== "string" || topicError(topic)) {
    const address = own(channel, "address");
    topic = typeof address === "string" ? topicFromAddress(address) : entry.channelId;
  }
  const problem = topicError(topic);
  if (problem) {
    warn(where, `skipped: topic ${JSON.stringify(topic)} isn't valid (${problem})`);
    return null;
  }
  const send = entry.senders[0];
  const sender = clip((send?.who ?? title).trim() || "?", MQTT_DEVICE_MAX, "sender", where, warn);
  const names = [...new Set(entry.receivers.map((r) => r.who).filter((w) => typeof w === "string" && w.trim()))];
  const receiver = clip(names.map((n) => n.trim()).join(", ") || "?", MQTT_DEVICE_MAX, "receiver", where, warn);
  const binding = send?.binding ?? entry.receivers[0]?.binding ?? {};
  const qos = [0, 1, 2].includes(binding.qos) ? binding.qos : 0;
  const retain = binding.retain === true;
  const rate = clip((send?.rate ?? "").replace(/\s+/g, " ").trim(), MQTT_RATE_MAX, "rate", where, warn);
  let notes = [message.description, message.summary].find((t) => typeof t === "string" && t.trim()) ?? "";
  notes = notes.trim();
  let payload = importPayload(message, { defaultContentType, resolver, where });
  if (payload.length > MQTT_PAYLOAD_MAX) {
    warn(where, `payload is ${payload.length} characters, more than ${MQTT_PAYLOAD_MAX}; left empty`);
    notes = `${notes}${notes ? "\n\n" : ""}(The payload was too large to import: ${payload.length} characters.)`;
    payload = "";
  }
  notes = clip(notes, MQTT_NOTES_MAX, "notes", where, warn);
  // One-line fields lose control characters the server would reject.
  const card = { topic, qos, retain, sender: oneLineText(sender), receiver: oneLineText(receiver), rate: oneLineText(rate), payload, notes: cleanText(notes) };
  const layout = own(message, "x-whiteboard");
  if (isObject(layout)) {
    const num = (v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= COORD_LIMIT;
    if (num(layout.x) && num(layout.y)) card.layout = { x: layout.x, y: layout.y };
    if (num(layout.w)) card.w = Math.min(MQTT_W_MAX, Math.max(MQTT_W_MIN, layout.w));
    if (typeof layout.color === "string" && /^#[0-9a-fA-F]{6}$/.test(layout.color)) card.color = layout.color.toLowerCase();
  }
  return card;
}

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const oneLineText = (s) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
const cleanText = (s) => s.replace(CONTROL, "");

function importPayload(message, { defaultContentType, resolver, where }) {
  const contentType = typeof message.contentType === "string" ? message.contentType : defaultContentType;
  const examples = Array.isArray(message.examples) ? message.examples : [];
  const example = examples.find((e) => isObject(e) && Object.hasOwn(e, "payload"))?.payload;
  let [schema] = message.payload === undefined ? [undefined] : resolver.resolve(message.payload, where);
  if (isObject(schema) && Object.hasOwn(schema, "schemaFormat") && Object.hasOwn(schema, "schema")) {
    if (!/json|asyncapi/i.test(String(schema.schemaFormat))) {
      resolver.warn(where, `schema format ${schema.schemaFormat} isn't JSON Schema; read it as one anyway`);
    }
    [schema] = resolver.resolve(schema.schema, where);
  }
  const isText = !/json/i.test(contentType);
  if (example !== undefined && (schema === undefined || own(schema, "x-inferred-from-example") === true || isText)) {
    if (typeof example === "string" && isText) return cleanText(example);
    return formatPayload(JSON.stringify(example)) ?? cleanText(JSON.stringify(example));
  }
  if (schema === undefined) return "";
  if (isText && isObject(schema) && schema.type === "string") return "";
  return cleanText(linesToText(render(schemaToTyped(schema, resolver, where))));
}

/**
 * Board positions for imported cards: cards with a saved layout keep it; the rest go in a grid with
 * one column per sender, from `origin`. Drops cards whose topic and sender already exist (`existing`),
 * or repeat an earlier card. Returns {place: [card with x, y, w, color], skipped}.
 */
export function placeCards(cards, existing, { origin, color, heightOf, gap = 24 }) {
  const seen = new Set(existing.map((c) => `${c.topic}\u0000${c.sender}`));
  const place = [];
  let skipped = 0;
  const columns = new Map(); // sender → {x, y}
  for (const card of cards) {
    const key = `${card.topic}\u0000${card.sender}`;
    if (seen.has(key)) {
      skipped++;
      continue;
    }
    seen.add(key);
    const { layout, ...fields } = card;
    const placed = { w: MQTT_W_DEFAULT, color, ...fields };
    if (layout) Object.assign(placed, layout);
    else {
      if (!columns.has(card.sender)) {
        columns.set(card.sender, { x: origin.x + columns.size * (MQTT_W_DEFAULT + 2 * gap), y: origin.y });
      }
      const col = columns.get(card.sender);
      placed.x = col.x;
      placed.y = col.y;
      col.y += heightOf(placed) + gap;
    }
    place.push(placed);
  }
  return { place, skipped };
}

