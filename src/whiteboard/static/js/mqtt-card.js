// Drawing MQTT message cards (docs/design/14-mqtt-message-card.md). A card's height follows its
// content at its width; the layout depends only on the card's own fields, so bounding boxes,
// hit testing and drawing agree on every client. Conflict warnings are an overlay on top.

import { isPattern } from "./mqtt-model.js";
import { analyzePayload } from "./payload.js";
import { measureFont, textFont, wrapText } from "./shapes.js";

const PAD = 10;
const TOPIC_SIZE = 15;
const BODY_SIZE = 13;
const SMALL_SIZE = 12;
const CODE_SIZE = 12;
const LINE = 1.35;
const BADGE_H = 16;
const RADIUS = 6;
const CONFLICT_BADGE = { text: "⚠", w: 20 };
/** Below this on-screen width only the frame, header band and topic are drawn. */
export const SIMPLE_BELOW_PX = 80;

export const monoFont = (size, weight = "") =>
  `${weight}${size}px ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace`;
const sansFont = (size, style = "") => `${style}${textFont(size)}`;

const TOKEN_COLORS = {
  key: "#1864ab",
  opt: "#868e96",
  type: "#2b8a3e",
  unknown: "#d9480f",
  string: "#a61e4d",
  number: "#5f3dc4",
  literal: "#5f3dc4",
  op: "#868e96",
  punct: "#495057",
  plain: "#212529",
};

const STATUS_BADGES = {
  typed: { text: "typed ✓", color: "#2b8a3e" },
  json: { text: "JSON ✓", color: "#2b8a3e" },
  invalid: { text: "invalid", color: "#e03131" },
  text: { text: "text", color: "#868e96" },
};

/** Break monospace text into chunks of at most `max` characters (anywhere). */
function chunks(text, max) {
  if (!text) return [""];
  const out = [];
  for (let i = 0; i < text.length; i += max) out.push(text.slice(i, i + max));
  return out;
}

/** Wrap highlighted lines ([class, text] tokens) to `max` characters per line. */
function wrapTokens(lines, max) {
  const out = [];
  for (const tokens of lines) {
    let line = [];
    let used = 0;
    for (const [cls, text] of tokens) {
      let rest = text;
      while (used + rest.length > max) {
        const take = max - used;
        if (take > 0) line.push([cls, rest.slice(0, take)]);
        out.push(line);
        line = [];
        used = 0;
        rest = rest.slice(Math.max(take, 0));
      }
      if (rest) {
        line.push([cls, rest]);
        used += rest.length;
      }
    }
    out.push(line);
  }
  return out;
}

function analysisOf(card) {
  if (card._payload?.text !== card.payload) {
    card._payload = { text: card.payload, analysis: analyzePayload(card.payload) };
  }
  return card._payload.analysis;
}

/** Badges for the header, right-aligned: QoS, retain, pattern. */
function headerBadges(card) {
  const badges = [{ text: `QoS ${card.qos}` }];
  if (card.retain) badges.push({ text: "R", title: "retained" });
  if (isPattern(card.topic)) badges.push({ text: "pattern" });
  const font = sansFont(11, "bold ");
  for (const b of badges) b.w = measureFont(font, b.text) + 10;
  return badges;
}

/** The card's layout in card-relative coordinates, cached on the object. */
export function cardLayout(card) {
  const key = [card.w, card.topic, card.qos, card.retain, card.sender, card.receiver, card.rate, card.payload, card.notes].join("\u0000");
  if (card._layout?.key === key) return card._layout;
  const inner = card.w - 2 * PAD;
  const badges = headerBadges(card);
  // Room for the conflict badge is always kept, so the layout doesn't depend on other cards.
  const badgesW = badges.reduce((sum, b) => sum + b.w + 4, 0) + CONFLICT_BADGE.w + 4;

  // Header band: the topic (monospace, breaks anywhere) beside the badges.
  const topicCharW = measureFont(monoFont(TOPIC_SIZE, "bold "), "M");
  const topicLines = chunks(card.topic, Math.max(4, Math.floor((inner - badgesW - 4) / topicCharW)));
  const topicLineH = TOPIC_SIZE * LINE;
  const bandH = Math.max(topicLines.length * topicLineH, BADGE_H) + 2 * 7;
  let y = bandH + 8;

  // sender → receiver
  const flowFont = sansFont(BODY_SIZE);
  const flowLines = wrapText(`${card.sender}  →  ${card.receiver}`, inner, (s) => measureFont(flowFont, s));
  const flowY = y;
  y += flowLines.length * BODY_SIZE * LINE;

  // rate
  let rate = null;
  if (card.rate) {
    const rateFont = sansFont(SMALL_SIZE);
    rate = { y, lines: wrapText(`⏱ ${card.rate}`, inner, (s) => measureFont(rateFont, s)) };
    y += rate.lines.length * SMALL_SIZE * LINE;
  }

  // payload box: a status row, then the (formatted) payload
  y += 6;
  const analysis = analysisOf(card);
  const codeCharW = measureFont(monoFont(CODE_SIZE), "M");
  const maxChars = Math.max(8, Math.floor((inner - 12) / codeCharW));
  let codeLines;
  if (analysis.kind === "empty") codeLines = [];
  else if (analysis.lines) codeLines = wrapTokens(analysis.lines, maxChars);
  else codeLines = wrapTokens(card.payload.replaceAll("\t", "  ").split("\n").map((l) => [["plain", l]]), maxChars);
  const codeLineH = CODE_SIZE * LINE;
  const statusH = 18;
  const payloadBox = {
    y,
    h: statusH + Math.max(codeLines.length, 1) * codeLineH + 8,
    lines: codeLines,
    empty: analysis.kind === "empty",
    badge: payloadBadge(analysis),
  };
  y += payloadBox.h + 8;

  // notes
  let notes = null;
  if (card.notes.trim()) {
    const notesFont = sansFont(SMALL_SIZE, "italic ");
    notes = { y, lines: wrapText(card.notes.trim(), inner, (s) => measureFont(notesFont, s)) };
    y += notes.lines.length * SMALL_SIZE * LINE + 6;
  }

  const layout = {
    key,
    height: Math.ceil(y + 4),
    bandH,
    badges,
    topicLines,
    topicLineH,
    flowY,
    flowLines,
    rate,
    payloadBox,
    codeLineH,
    statusH,
    notes,
  };
  card._layout = layout;
  return layout;
}

function payloadBadge(analysis) {
  if (analysis.kind === "empty") return null;
  if (analysis.kind === "typed" && analysis.facts.unknown.length) {
    const n = analysis.facts.unknown.length;
    return { text: `⚠ ${n} unknown type${n === 1 ? "" : "s"}`, color: "#d9480f" };
  }
  return STATUS_BADGES[analysis.kind];
}

export function cardHeight(card) {
  return cardLayout(card).height;
}

function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawBadge(ctx, x, y, badge, { fill, color }) {
  ctx.fillStyle = fill;
  roundedRect(ctx, x, y, badge.w, BADGE_H, 4);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.fillText(badge.text, x + badge.w / 2, y + BADGE_H / 2 + 0.5);
}

function wavy(ctx, x, y, w) {
  ctx.beginPath();
  for (let i = 0; i <= w; i += 2) ctx.lineTo(x + i, y + (i % 4 === 0 ? 0 : 1.5));
  ctx.stroke();
}

/**
 * Draw a card in board coordinates. `scale` (screen px per board unit) picks the simplified
 * drawing when the card is small on screen; `conflict` adds the warning marker.
 */
export function drawCard(ctx, card, { scale = Number.POSITIVE_INFINITY, conflict = false } = {}) {
  const L = cardLayout(card);
  const { x, y, w } = card;
  ctx.save();
  // Frame and header band.
  roundedRect(ctx, x, y, w, L.height, RADIUS);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = card.color;
  ctx.stroke();
  ctx.save();
  roundedRect(ctx, x, y, w, L.height, RADIUS);
  ctx.clip();
  ctx.fillStyle = card.color;
  ctx.fillRect(x, y, w, L.bandH);
  ctx.restore();

  ctx.textBaseline = "middle";
  ctx.fillStyle = "#ffffff";
  ctx.font = monoFont(TOPIC_SIZE, "bold ");
  ctx.textAlign = "left";
  const simple = w * scale < SIMPLE_BELOW_PX;
  const topicLines = simple ? L.topicLines.slice(0, 1) : L.topicLines;
  topicLines.forEach((line, i) => ctx.fillText(line, x + PAD, y + 7 + (i + 0.5) * L.topicLineH));
  if (!simple) drawDetails(ctx, card, L, conflict);
  ctx.restore();
}

function drawDetails(ctx, card, L, conflict) {
  const { x, y, w } = card;
  // Header badges, right-aligned.
  ctx.font = sansFont(11, "bold ");
  ctx.textAlign = "center";
  let bx = x + w - PAD;
  for (const badge of [...L.badges].reverse()) {
    bx -= badge.w;
    drawBadge(ctx, bx, y + 7, badge, { fill: "#ffffff33", color: "#ffffff" });
    bx -= 4;
  }
  if (conflict) {
    bx -= CONFLICT_BADGE.w;
    ctx.font = sansFont(12, "bold ");
    drawBadge(ctx, bx, y + 7, CONFLICT_BADGE, { fill: "#f08c00", color: "#ffffff" });
  }
  ctx.textAlign = "left";
  // sender → receiver
  ctx.fillStyle = "#343a40";
  ctx.font = sansFont(BODY_SIZE);
  L.flowLines.forEach((line, i) => ctx.fillText(line, x + PAD, y + L.flowY + (i + 0.5) * BODY_SIZE * LINE));
  // rate
  if (L.rate) {
    ctx.fillStyle = "#868e96";
    ctx.font = sansFont(SMALL_SIZE);
    L.rate.lines.forEach((line, i) => ctx.fillText(line, x + PAD, y + L.rate.y + (i + 0.5) * SMALL_SIZE * LINE));
  }
  // payload box
  const P = L.payloadBox;
  const px = x + PAD;
  const pw = w - 2 * PAD;
  ctx.fillStyle = "#f1f3f5";
  roundedRect(ctx, px, y + P.y, pw, P.h, 4);
  ctx.fill();
  ctx.font = sansFont(10.5);
  ctx.fillStyle = "#868e96";
  ctx.fillText("payload", px + 6, y + P.y + L.statusH / 2 + 1);
  if (P.badge) {
    ctx.font = sansFont(10.5, "bold ");
    ctx.fillStyle = P.badge.color;
    ctx.textAlign = "right";
    ctx.fillText(P.badge.text, px + pw - 6, y + P.y + L.statusH / 2 + 1);
    ctx.textAlign = "left";
  }
  const codeTop = y + P.y + L.statusH;
  if (P.empty) {
    ctx.font = sansFont(CODE_SIZE, "italic ");
    ctx.fillStyle = "#adb5bd";
    ctx.fillText("(no payload)", px + 6, codeTop + L.codeLineH / 2);
  } else {
    ctx.font = monoFont(CODE_SIZE);
    const charW = measureFont(ctx.font, "M");
    P.lines.forEach((tokens, i) => {
      let cx = px + 6;
      const cy = codeTop + (i + 0.5) * L.codeLineH;
      for (const [cls, text] of tokens) {
        ctx.fillStyle = TOKEN_COLORS[cls] ?? TOKEN_COLORS.plain;
        ctx.fillText(text, cx, cy);
        if (cls === "unknown") {
          ctx.strokeStyle = TOKEN_COLORS.unknown;
          ctx.lineWidth = 1;
          wavy(ctx, cx, cy + CODE_SIZE / 2 + 1, text.length * charW);
        }
        cx += text.length * charW;
      }
    });
  }
  // notes
  if (L.notes) {
    ctx.fillStyle = "#495057";
    ctx.font = sansFont(SMALL_SIZE, "italic ");
    L.notes.lines.forEach((line, i) => ctx.fillText(line, x + PAD, y + L.notes.y + (i + 0.5) * SMALL_SIZE * LINE));
  }
}
