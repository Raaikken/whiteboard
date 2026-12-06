// MQTT payloads: classification, the typed payload notation, canonical formatting and
// highlighting (docs/design/14-mqtt-message-card.md). Pure functions, no DOM: tested under Node.
//
// The notation is JSON where a value may also be a type: `int16`, `char[16]`, `[uint16]`,
// `"on" | "off"`, `string | null`, plus optional keys (`"rssi?": int8`).

export const KNOWN_TYPES = new Set([
  "int", "uint", "int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64",
  "float", "double", "bool", "char", "string", "bytes",
]);

export const MAX_FIXED_SIZE = 65535;
const TYPE_RE = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(\d+)\])?$/;
const KEYWORDS = new Set(["true", "false", "null"]);

export class PayloadError extends Error {
  constructor(message, line, col) {
    super(message);
    this.line = line;
    this.col = col;
  }
}

// ---------------------------------------------------------------- parser

/** Parse the typed notation (a superset of JSON) into an AST, or throw PayloadError. */
export function parseTyped(text) {
  return new Parser(text).document();
}

class Parser {
  constructor(text) {
    this.s = text;
    this.i = 0;
  }

  fail(message, at = this.i) {
    let line = 1;
    let col = 1;
    for (let k = 0; k < at && k < this.s.length; k++) {
      if (this.s[k] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
    }
    throw new PayloadError(message, line, col);
  }

  ws() {
    while (this.i < this.s.length && " \t\n\r".includes(this.s[this.i])) this.i++;
  }

  peek() {
    this.ws();
    return this.s[this.i];
  }

  expect(ch, what) {
    if (this.peek() !== ch) this.fail(`expected ${what}`);
    this.i++;
  }

  document() {
    const value = this.value();
    this.ws();
    if (this.i < this.s.length) this.fail("unexpected text after the payload");
    return value;
  }

  value() {
    const first = this.single();
    if (this.peek() !== "|") return first;
    const alts = [first];
    while (this.peek() === "|") {
      this.i++;
      alts.push(this.single());
    }
    return { t: "union", alts };
  }

  single() {
    const ch = this.peek();
    if (ch === undefined) this.fail("unexpected end of the payload");
    if (ch === "{") return this.object();
    if (ch === "[") return this.array();
    if (ch === '"') return this.stringValue();
    if (ch === "-" || (ch >= "0" && ch <= "9")) return this.number();
    if (/[A-Za-z_]/.test(ch)) return this.word();
    this.fail(`unexpected "${ch}"`);
  }

  object() {
    this.i++; // {
    const entries = [];
    if (this.peek() === "}") {
      this.i++;
      return { t: "object", entries };
    }
    for (;;) {
      if (this.peek() !== '"') this.fail("expected a key in double quotes");
      const keyAt = this.i;
      const { raw } = this.string();
      // A literal "?" just before the closing quote marks an optional key; "?" doesn't.
      const optional = raw.endsWith("?") && !raw.endsWith("\\?");
      const key = optional ? raw.slice(0, -1) : raw;
      if (optional && !key) this.fail("a key can't be just ?", keyAt);
      this.expect(":", '":"');
      entries.push({ key, optional, value: this.value() });
      const next = this.peek();
      if (next === ",") {
        this.i++;
        continue;
      }
      if (next === "}") {
        this.i++;
        return { t: "object", entries };
      }
      this.fail('expected "," or "}"');
    }
  }

  array() {
    this.i++; // [
    const items = [];
    if (this.peek() === "]") {
      this.i++;
      return { t: "array", items };
    }
    for (;;) {
      items.push(this.value());
      const next = this.peek();
      if (next === ",") {
        this.i++;
        continue;
      }
      if (next === "]") {
        this.i++;
        return { t: "array", items };
      }
      this.fail('expected "," or "]"');
    }
  }

  /** A JSON string; returns its raw source (without quotes) and decoded value. */
  string() {
    const start = ++this.i;
    let value = "";
    while (this.i < this.s.length) {
      const ch = this.s[this.i];
      if (ch === '"') {
        const raw = this.s.slice(start, this.i);
        this.i++;
        return { raw, value };
      }
      if (ch === "\n") this.fail("a string can't span lines");
      if (ch < " ") this.fail("control character in a string");
      if (ch === "\\") {
        const esc = this.s[this.i + 1];
        const simple = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (esc in simple) {
          value += simple[esc];
          this.i += 2;
        } else if (esc === "u" && /^[0-9a-fA-F]{4}$/.test(this.s.slice(this.i + 2, this.i + 6))) {
          value += String.fromCharCode(Number.parseInt(this.s.slice(this.i + 2, this.i + 6), 16));
          this.i += 6;
        } else {
          this.fail("invalid escape in a string");
        }
        continue;
      }
      value += ch;
      this.i++;
    }
    this.fail("unterminated string", start - 1);
  }

  stringValue() {
    const { raw, value } = this.string();
    // A quoted type name is a type, unless it is written with escapes (then it's a constant).
    const m = !raw.includes("\\") && TYPE_RE.exec(value);
    if (m && KNOWN_TYPES.has(m[1])) return this.typeNode(m[1], m[2]);
    return { t: "string", raw };
  }

  number() {
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(this.s.slice(this.i));
    if (!m) this.fail("invalid number");
    this.i += m[0].length;
    return { t: "number", raw: m[0] };
  }

  word() {
    const start = this.i;
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.s.slice(this.i));
    this.i += m[0].length;
    const name = m[0];
    if (KEYWORDS.has(name)) return { t: "literal", raw: name };
    let size;
    if (this.s[this.i] === "[") {
      const sm = /^\[(\d+)\]/.exec(this.s.slice(this.i));
      if (!sm) this.fail("expected a size like [16]");
      this.i += sm[0].length;
      size = sm[1];
    }
    return this.typeNode(name, size, start);
  }

  typeNode(name, size, at = this.i) {
    if (size !== undefined) {
      const n = Number(size);
      if (!(n >= 1 && n <= MAX_FIXED_SIZE)) this.fail(`size must be 1–${MAX_FIXED_SIZE}`, at);
      return { t: "type", name, size: n };
    }
    return { t: "type", name };
  }
}

// ---------------------------------------------------------------- analysis

function walk(node, fn) {
  fn(node);
  if (node.t === "object") for (const e of node.entries) walk(e.value, fn);
  else if (node.t === "array") for (const item of node.items) walk(item, fn);
  else if (node.t === "union") for (const alt of node.alts) walk(alt, fn);
}

/** Facts about a parsed payload: types used, unknown type names, field count, notation features. */
export function inspect(ast) {
  const facts = { types: 0, unknown: [], fields: 0, unions: 0, optional: 0 };
  walk(ast, (n) => {
    if (n.t === "type") {
      facts.types++;
      if (!KNOWN_TYPES.has(n.name) && !facts.unknown.includes(n.name)) facts.unknown.push(n.name);
    } else if (n.t === "object") {
      facts.fields += n.entries.length;
      facts.optional += n.entries.filter((e) => e.optional).length;
    } else if (n.t === "union") {
      facts.unions++;
    }
  });
  return facts;
}

/**
 * Classify a payload (docs/design/14 "Payload"):
 *   {kind: "empty"} | {kind: "text"} | {kind: "invalid", error}
 *   | {kind: "typed" | "json", ast, facts, lines}   (lines: highlighted canonical form)
 */
export function analyzePayload(text) {
  if (!text.trim()) return { kind: "empty" };
  const head = text.trimStart()[0];
  const structured = head === "{" || head === "[";
  let ast;
  try {
    ast = parseTyped(text);
  } catch (e) {
    if (!(e instanceof PayloadError)) throw e;
    return structured ? { kind: "invalid", error: e } : { kind: "text" };
  }
  const facts = inspect(ast);
  const typed = facts.types > 0 || facts.unions > 0 || facts.optional > 0;
  // Outside {…} and […], only known types make a typed payload (`float`, `"on" | "off"`): a bare
  // scalar like `21.5` or a word like `ON` is a text payload.
  if (!structured && (!typed || facts.unknown.length)) return { kind: "text" };
  return { kind: typed ? "typed" : "json", ast, facts, lines: render(ast) };
}

/** The canonical form of a typed or JSON payload, or null if it isn't one. */
export function formatPayload(text) {
  const a = analyzePayload(text);
  return a.lines ? linesToText(a.lines) : null;
}

export function linesToText(lines) {
  return lines.map((tokens) => tokens.map(([, t]) => t).join("")).join("\n");
}

/** One-line editor status for a payload. */
export function payloadStatus(analysis) {
  switch (analysis.kind) {
    case "empty":
      return "no payload";
    case "text":
      return "text";
    case "json":
      return "JSON example";
    case "invalid": {
      const { message, line, col } = analysis.error;
      return `invalid: ${message} at ${line}:${col}`;
    }
    default: {
      const { fields, unknown } = analysis.facts;
      const n = fields === 1 ? "1 field" : `${fields} fields`;
      if (!unknown.length) return `typed (${n})`;
      const what = unknown.length === 1 ? "unknown type" : "unknown types";
      return `typed (${n}), ${unknown.length} ${what}: ${unknown.join(", ")}`;
    }
  }
}

// ---------------------------------------------------------------- canonical form

const INDENT = "  ";

/** True for nodes printed on one line: scalars, types, unions of those, and arrays of those. */
function isFlat(node) {
  if (node.t === "object") return node.entries.length === 0;
  if (node.t === "array") return node.items.every(isFlat);
  if (node.t === "union") return node.alts.every(isFlat);
  return true;
}

/**
 * The canonical form as highlighted lines: each line is a list of [class, text] tokens.
 * Classes: punct, key, opt, type, unknown, string, number, literal, op.
 */
export function render(ast) {
  const lines = [[]];
  const out = (cls, text) => lines[lines.length - 1].push([cls, text]);
  const newline = (depth) => {
    lines.push([]);
    if (depth) out("punct", INDENT.repeat(depth));
  };
  const emit = (node, depth) => {
    switch (node.t) {
      case "object":
        if (!node.entries.length) return out("punct", "{}");
        out("punct", "{");
        node.entries.forEach((e, i) => {
          newline(depth + 1);
          out("key", `"${e.key}`);
          if (e.optional) out("opt", "?");
          out("key", '"');
          out("punct", ": ");
          emit(e.value, depth + 1);
          if (i < node.entries.length - 1) out("punct", ",");
        });
        newline(depth);
        out("punct", "}");
        return;
      case "array":
        if (isFlat(node)) {
          out("punct", "[");
          node.items.forEach((item, i) => {
            if (i) out("punct", ", ");
            emit(item, depth);
          });
          out("punct", "]");
          return;
        }
        out("punct", "[");
        node.items.forEach((item, i) => {
          newline(depth + 1);
          emit(item, depth + 1);
          if (i < node.items.length - 1) out("punct", ",");
        });
        newline(depth);
        out("punct", "]");
        return;
      case "union":
        node.alts.forEach((alt, i) => {
          if (i) out("op", " | ");
          emit(alt, depth);
        });
        return;
      case "type":
        out(KNOWN_TYPES.has(node.name) ? "type" : "unknown", node.size ? `${node.name}[${node.size}]` : node.name);
        return;
      case "string":
        out("string", `"${node.raw}"`);
        return;
      case "number":
        out("number", node.raw);
        return;
      case "literal":
        out("literal", node.raw);
        return;
    }
  };
  emit(ast, 0);
  return lines;
}

/** What payload comparison uses: canonical text for typed/JSON, the trimmed text otherwise. */
export function canonicalPayload(text) {
  const a = analyzePayload(text);
  if (a.kind === "empty") return { kind: "empty", text: "" };
  if (a.lines) return { kind: a.kind, text: linesToText(a.lines) };
  return { kind: a.kind, text: text.trim() };
}
