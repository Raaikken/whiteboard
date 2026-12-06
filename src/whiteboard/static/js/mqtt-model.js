// MQTT cards without the DOM: topic rules, conflict detection and the Markdown export
// (docs/design/14-mqtt-message-card.md). Tested under Node.

import { analyzePayload, canonicalPayload, linesToText } from "./payload.js";

// Limits, matching protocol.py.
export const MQTT_TOPIC_MAX = 256;
export const MQTT_DEVICE_MAX = 128;
export const MQTT_RATE_MAX = 64;
export const MQTT_NOTES_MAX = 1000;
export const MQTT_PAYLOAD_MAX = 8000;
export const MQTT_W_MIN = 160;
export const MQTT_W_MAX = 1200;
export const MQTT_W_DEFAULT = 320;

/** Why `topic` isn't a valid topic or subscription pattern, or null if it is (like protocol.py). */
export function topicError(topic) {
  if (!topic) return "the topic is required";
  if (topic.length > MQTT_TOPIC_MAX) return `at most ${MQTT_TOPIC_MAX} characters`;
  if (/[\u0000-\u001f\u007f]/.test(topic)) return "no control characters";
  if (topic !== topic.trim()) return "no spaces at the start or end";
  const levels = topic.split("/");
  for (let i = 0; i < levels.length; i++) {
    const level = levels[i];
    if (level.includes("+") && level !== "+") return `"+" must fill a whole level (level ${i + 1})`;
    if (level.includes("#") && (level !== "#" || i !== levels.length - 1)) {
      return `"#" must be the whole last level (level ${i + 1})`;
    }
  }
  return null;
}

/** A topic with wildcards describes a subscription, not a message. */
export function isPattern(topic) {
  return topic.split("/").some((level) => level === "+" || level === "#");
}

/** Device names used on cards (senders and each comma-separated receiver), sorted. */
export function deviceNames(cards) {
  const names = new Set();
  for (const c of cards) {
    names.add(c.sender);
    for (const r of c.receiver.split(",")) if (r.trim()) names.add(r.trim());
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

export function topics(cards) {
  return [...new Set(cards.map((c) => c.topic))].sort();
}

// ---------------------------------------------------------------- conflicts

/** How cards `a` and `b` on the same topic disagree; empty if they don't. */
export function differences(a, b) {
  const diffs = [];
  if (a.qos !== b.qos) diffs.push(`QoS ${a.qos} vs ${b.qos}`);
  if (a.retain !== b.retain) diffs.push(`retain ${a.retain ? "on" : "off"} vs ${b.retain ? "on" : "off"}`);
  const pa = canonicalPayload(a.payload);
  const pb = canonicalPayload(b.payload);
  // Empty means "not specified"; a typed payload and a JSON example describe different things.
  const kinds = `${pa.kind}/${pb.kind}`;
  const comparable = !kinds.includes("empty") && kinds !== "typed/json" && kinds !== "json/typed";
  if (comparable && pa.text !== pb.text) diffs.push("payload differs");
  return diffs;
}

/**
 * Cards that conflict with others on exactly the same topic (wildcard topics are skipped).
 * Returns Map op_id → [{op_id, diffs}] for each other card it disagrees with.
 */
export function findConflicts(cards) {
  const byTopic = new Map();
  for (const c of cards) {
    if (isPattern(c.topic)) continue;
    if (!byTopic.has(c.topic)) byTopic.set(c.topic, []);
    byTopic.get(c.topic).push(c);
  }
  const result = new Map();
  for (const group of byTopic.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const diffs = differences(group[i], group[j]);
        if (!diffs.length) continue;
        for (const [x, y] of [
          [group[i], group[j]],
          [group[j], group[i]],
        ]) {
          if (!result.has(x.op_id)) result.set(x.op_id, []);
          result.get(x.op_id).push({ op_id: y.op_id, diffs });
        }
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------- Markdown export

const cell = (s) => String(s).replaceAll("|", "\\|").replaceAll("\n", " ");
const code = (s) => (s.includes("`") ? `\`\` ${s} \`\`` : `\`${s}\``);

function fence(text, lang = "") {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

/** The board's MQTT messages as Markdown: a table, one section per message, then conflicts. */
export function mqttMarkdown(boardId, cards) {
  const sorted = [...cards].sort(
    (a, b) => a.topic.localeCompare(b.topic) || a.sender.localeCompare(b.sender) || a.op_id - b.op_id,
  );
  const out = [`# MQTT messages: ${boardId}`, ""];
  if (!sorted.length) {
    out.push("No MQTT messages on this board.", "");
    return out.join("\n");
  }
  out.push("| Topic | QoS | Retain | Sender | Receiver | Rate |", "|---|---|---|---|---|---|");
  for (const c of sorted) {
    out.push(
      `| ${cell(code(c.topic))} | ${c.qos} | ${c.retain ? "yes" : "no"} | ${cell(c.sender)} | ${cell(c.receiver)} | ${cell(c.rate)} |`,
    );
  }
  for (const c of sorted) {
    out.push("", `## ${code(c.topic)}`, "");
    const facts = [`${c.sender} → ${c.receiver}`, `QoS ${c.qos}`];
    if (c.retain) facts.push("retained");
    if (c.rate) facts.push(c.rate);
    if (isPattern(c.topic)) facts.push("subscription pattern");
    out.push(facts.join(" · "), "");
    const a = analyzePayload(c.payload);
    if (a.kind === "empty") out.push("*(no payload)*");
    else if (a.kind === "json") out.push(fence(linesToText(a.lines), "json"));
    else if (a.kind === "typed") out.push(fence(linesToText(a.lines)));
    else out.push(fence(c.payload));
    if (c.notes.trim()) out.push("", c.notes.trim());
  }
  const conflicts = findConflicts(sorted);
  if (conflicts.size) {
    out.push("", "## Conflicts", "");
    const seen = new Set();
    const byId = new Map(sorted.map((c) => [c.op_id, c]));
    for (const c of sorted) {
      for (const { op_id, diffs } of conflicts.get(c.op_id) ?? []) {
        const key = [c.op_id, op_id].sort((x, y) => x - y).join("-");
        if (seen.has(key)) continue;
        seen.add(key);
        const other = byId.get(op_id);
        out.push(`- ${code(c.topic)}: ${diffs.join(", ")} (${c.sender} vs ${other.sender})`);
      }
    }
  }
  out.push("");
  return out.join("\n");
}
