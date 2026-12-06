// Export (docs/design/09-export.md): PNG rendered client-side, JSON from the server.

import { cardConflicts, drawObject } from "./render.js";
import { bbox, contentBox, intersects } from "./state.js";
import { mqttMarkdown } from "./mqtt-model.js";
import { toast } from "./ui.js";

export const MAX_EXPORT_PX = 8192;
export const MAX_EXPORT_PIXELS = 16e6; // iOS Safari's canvas area limit
const BOARD_MARGIN = 32;
const BOARD_SCALE = 2;

/**
 * Output size for exporting board-space `rect` at `scale` (output px per board unit),
 * scaled down to stay within the browser's canvas limits.
 */
export function exportSize(rect, scale) {
  const bw = Math.max(rect.x1 - rect.x0, 1);
  const bh = Math.max(rect.y1 - rect.y0, 1);
  let s = Math.min(scale, MAX_EXPORT_PX / Math.max(bw, bh));
  s = Math.min(s, Math.sqrt(MAX_EXPORT_PIXELS / (bw * bh)));
  return { scale: s, width: Math.max(1, Math.round(bw * s)), height: Math.max(1, Math.round(bh * s)) };
}

/** Render `rect` of the board into a new canvas with a white background. */
export function renderToCanvas(objects, rect, scale) {
  const size = exportSize(rect, scale);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, size.width, size.height);
  ctx.setTransform(size.scale, 0, 0, size.scale, -rect.x0 * size.scale, -rect.y0 * size.scale);
  const conflicts = cardConflicts(objects);
  for (const obj of objects.values()) {
    if (intersects(bbox(obj), rect)) drawObject(ctx, obj, { conflict: conflicts.has(obj.op_id) });
  }
  return { canvas, ...size };
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function download(url, filename) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
}

/**
 * Export as PNG. `what` is "view" (the viewport at the current zoom) or "board"
 * (every object plus a margin; falls back to the view when the board is empty).
 * Resolves to the export details, for tests.
 */
export function exportPng(app, what) {
  const { view, renderer, state } = app;
  let rect;
  let scale;
  const box = what === "board" ? contentBox(state.objects) : null;
  if (box) {
    rect = {
      x0: box.x0 - BOARD_MARGIN,
      y0: box.y0 - BOARD_MARGIN,
      x1: box.x1 + BOARD_MARGIN,
      y1: box.y1 + BOARD_MARGIN,
    };
    scale = BOARD_SCALE;
  } else {
    rect = view.visibleRect(renderer.width, renderer.height);
    scale = view.scale * (window.devicePixelRatio || 1);
  }
  const result = renderToCanvas(state.objects, rect, scale);
  const filename = `board-${app.boardId}-${stamp()}.png`;
  return new Promise((resolve, reject) => {
    result.canvas.toBlob((blob) => {
      if (!blob) {
        toast("Couldn't create the image");
        reject(new Error("toBlob failed"));
        return;
      }
      const url = URL.createObjectURL(blob);
      download(url, filename);
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      if (result.scale < scale * 0.999) {
        toast(`Large board: exported at ${Math.round((result.scale / scale) * 100)}% size`);
      }
      resolve({ filename, width: result.width, height: result.height, scale: result.scale, size: blob.size });
    }, "image/png");
  });
}

export function exportJson(app) {
  download(`/b/${encodeURIComponent(app.boardId)}/export.json`, "");
}

/** The board's MQTT cards as a Markdown spec (docs/design/14-mqtt-message-card.md). */
export function exportMarkdown(app) {
  const cards = [...app.state.objects.values()].filter((o) => o.type === "mqtt");
  const text = mqttMarkdown(app.boardId, cards);
  const filename = `${app.boardId}-mqtt.md`;
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
  download(url, filename);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { filename, text };
}
