// AsyncAPI export dialog and import flow (docs/design/15-asyncapi.md). The YAML library is loaded on
// first use, so ordinary page loads don't pay for it (ADR 0012).

import {
  IMPORT_FILE_MAX,
  ImportError,
  buildAsyncApi,
  exportDevices,
  idFrom,
  parseAsyncApi,
  placeCards,
} from "./asyncapi.js";
import { cardHeight } from "./mqtt-card.js";
import { errorText, toast } from "./ui.js";

/**
 * The AsyncAPI export is hidden in the menu until its output has been checked with the AsyncAPI CLI
 * validator (docs/design/15-asyncapi.md, Testing). Import stays available. Set to true to re-enable.
 */
export const ASYNCAPI_EXPORT_ENABLED = false;

const CARD_FIELDS = ["w", "topic", "qos", "retain", "sender", "receiver", "rate", "payload", "notes", "color"];
const IMPORT_GAP_MS = 25; // 40 ops/s, well below the server's 100 ops/s per connection
const round2 = (v) => Math.round(v * 100) / 100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let yamlModule = null;
/** js-yaml, loaded once. */
export function yaml() {
  yamlModule ??= import("../vendor/js-yaml.mjs");
  return yamlModule;
}

const cardsOf = (app) => [...app.state.objects.values()].filter((o) => o.type === "mqtt");

function download(text, filename, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A centered panel with a title; Escape or the close callback removes it. */
function dialog(title, className) {
  const el = document.createElement("div");
  el.className = `panel asyncapi-dialog ${className}`;
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", title);
  const head = document.createElement("strong");
  head.textContent = title;
  el.append(head);
  el.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") el.remove();
  });
  document.body.append(el);
  return el;
}

function button(text, onClick, primary = false) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  if (primary) b.className = "primary";
  b.addEventListener("click", onClick);
  return b;
}

// ---------------------------------------------------------------- export

/** Build the YAML (for one device, or the whole board with `device` null). For tests too. */
export async function asyncApiYaml(app, { device = null, version = app.state.settings.asyncapi_version } = {}) {
  const { dump } = await yaml();
  const doc = buildAsyncApi(app.boardId, cardsOf(app), { version, device });
  const text = dump(doc, { noRefs: true });
  const filename = device ? `${app.boardId}-${idFrom(device)}-asyncapi.yaml` : `${app.boardId}-asyncapi.yaml`;
  return { filename, text, doc };
}

/** The export dialog: board-wide or one device, and the board's spec version. */
export function openExportDialog(app) {
  document.querySelector(".asyncapi-export")?.remove();
  const cards = cardsOf(app);
  if (!cards.length) {
    toast("There are no MQTT cards to export");
    return null;
  }
  const el = dialog("Export AsyncAPI", "asyncapi-export");
  const scope = document.createElement("select");
  scope.name = "scope";
  scope.append(new Option("Whole board (every device)", ""));
  for (const d of exportDevices(cards)) scope.append(new Option(`Only ${d}`, d));
  const version = document.createElement("input");
  version.name = "version";
  version.value = app.state.settings.asyncapi_version;
  version.placeholder = "1.0.0";
  version.maxLength = 32;
  version.spellcheck = false;
  const field = (label, input, hint) => {
    const l = document.createElement("label");
    l.className = "asyncapi-field";
    l.append(label, input);
    if (hint) {
      const h = document.createElement("small");
      h.textContent = hint;
      l.append(h);
    }
    return l;
  };
  const actions = document.createElement("div");
  actions.className = "asyncapi-actions";
  const go = async () => {
    const v = version.value.trim();
    if (v !== app.state.settings.asyncapi_version) {
      const ack = await app.net.request("settings", { asyncapi_version: v });
      if (ack.error) {
        toast(errorText(ack));
        return;
      }
    }
    const result = await asyncApiYaml(app, { device: scope.value || null, version: v });
    download(result.text, result.filename, "application/yaml");
    el.remove();
  };
  actions.append(button("Cancel", () => el.remove()), button("Download YAML", go, true));
  el.append(
    field("Scope", scope, "One device gives that application's own document."),
    field("Version (info.version)", version, "Saved on the board for everyone; empty means 1.0.0."),
    actions,
  );
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") go();
  });
  scope.focus();
  return el;
}

// ---------------------------------------------------------------- import

/** Ask for a file, then import it. */
export function pickImportFile(app) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".yaml,.yml,.json,application/yaml,application/json";
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    if (file) importFile(app, file);
  });
  input.click();
}

export async function importFile(app, file) {
  if (file.size > IMPORT_FILE_MAX) {
    showReport({ error: `The file is larger than ${IMPORT_FILE_MAX / 1024 / 1024} MiB.` });
    return null;
  }
  return importText(app, await file.text());
}

/** Parse, place and send the cards; resolves to the report (also shown in a dialog). */
export async function importText(app, text) {
  let parsed;
  try {
    const { load } = await yaml();
    parsed = parseAsyncApi(load(text));
  } catch (e) {
    const error = e instanceof ImportError ? e.message : `The file couldn't be read: ${e.message.split("\n")[0]}`;
    return showReport({ error });
  }
  const { view, renderer } = app;
  const rect = view.visibleRect(renderer.width, renderer.height);
  const { place, skipped } = placeCards(parsed.cards, cardsOf(app), {
    origin: { x: rect.x0 + 40 / view.scale, y: rect.y0 + 80 / view.scale },
    color: app.style.color,
    heightOf: (card) => cardHeight({ ...card }), // measure a copy: the layout is cached on the object
  });
  const report = { created: 0, skipped, total: place.length, warnings: parsed.warnings, error: null };
  const progress = showProgress(place.length);
  const created = [];
  for (const [i, card] of place.entries()) {
    if (i) await sleep(IMPORT_GAP_MS);
    const fields = Object.fromEntries(CARD_FIELDS.map((f) => [f, card[f]]));
    const ack = await app.net.request("mqtt", { ...fields, x: round2(card.x), y: round2(card.y) });
    if (ack.error) {
      const why = ack.message && ack.error !== "timeout" ? ack.message : errorText(ack);
      report.error = `Stopped after ${report.created} of ${place.length} cards, at ${card.topic}: ${why}`;
      break;
    }
    report.created++;
    created.push(ack.op_id);
    progress.update(report.created);
  }
  progress.close();
  app.history?.create(created); // the whole import is one undo step
  return showReport(report);
}

function showProgress(total) {
  if (total < 2) return { update() {}, close() {} };
  const el = dialog("Importing…", "asyncapi-progress");
  const bar = document.createElement("progress");
  bar.max = total;
  bar.value = 0;
  const label = document.createElement("span");
  label.textContent = `0 of ${total}`;
  el.append(bar, label);
  return {
    update(n) {
      bar.value = n;
      label.textContent = `${n} of ${total}`;
    },
    close: () => el.remove(),
  };
}

function showReport(report) {
  document.querySelector(".asyncapi-report")?.remove();
  const el = dialog("AsyncAPI import", "asyncapi-report");
  const lines = [];
  if (report.created !== undefined) {
    lines.push(`${report.created} card${report.created === 1 ? "" : "s"} created.`);
    if (report.skipped) lines.push(`${report.skipped} skipped: their topic and sender are already on the board.`);
  }
  for (const text of lines) {
    const p = document.createElement("p");
    p.textContent = text;
    el.append(p);
  }
  if (report.error) {
    const p = document.createElement("p");
    p.className = "asyncapi-error";
    p.textContent = report.error;
    el.append(p);
  }
  if (report.warnings?.length) {
    const list = document.createElement("ul");
    list.className = "asyncapi-warnings";
    for (const { where, message } of report.warnings) {
      const li = document.createElement("li");
      const b = document.createElement("code");
      b.textContent = where;
      li.append(b, ` ${message}`);
      list.append(li);
    }
    const head = document.createElement("p");
    head.textContent = `${report.warnings.length} warning${report.warnings.length === 1 ? "" : "s"}:`;
    el.append(head, list);
  }
  const actions = document.createElement("div");
  actions.className = "asyncapi-actions";
  const ok = button("OK", () => el.remove(), true);
  actions.append(ok);
  el.append(actions);
  ok.focus();
  return report;
}
