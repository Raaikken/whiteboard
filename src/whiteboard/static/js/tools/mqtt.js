// The MQTT tool and message editor (docs/design/14-mqtt-message-card.md). Click the board to
// open the editor there; Save creates the card. Editing an existing card sends only the fields
// that changed, so two people editing different fields of one card don't overwrite each other.

import {
  MQTT_DEVICE_MAX,
  MQTT_NOTES_MAX,
  MQTT_PAYLOAD_MAX,
  MQTT_RATE_MAX,
  MQTT_TOPIC_MAX,
  MQTT_W_DEFAULT,
  deviceNames,
  findConflicts,
  topicError,
  topics,
} from "../mqtt-model.js";
import { analyzePayload, formatPayload, payloadStatus } from "../payload.js";
import { errorText, toast } from "../ui.js";

const FIELDS = ["topic", "qos", "retain", "sender", "receiver", "rate", "payload", "notes"];
const round2 = (v) => Math.round(v * 100) / 100;

const TEMPLATE = `
  <div class="mqtt-head"><strong class="mqtt-title"></strong></div>
  <label class="mqtt-field">Topic
    <input name="topic" list="mqtt-topics" spellcheck="false" autocomplete="off" maxlength="${MQTT_TOPIC_MAX}"
      placeholder="sensors/kitchen/temp">
  </label>
  <div class="mqtt-error" data-for="topic"></div>
  <div class="mqtt-row">
    <span class="mqtt-label">QoS</span>
    <span class="mqtt-seg" role="radiogroup" aria-label="QoS">
      <button type="button" role="radio" data-qos="0">0</button><button type="button" role="radio" data-qos="1">1</button><button type="button" role="radio" data-qos="2">2</button>
    </span>
    <label class="mqtt-check"><input type="checkbox" name="retain"> Retain</label>
  </div>
  <div class="mqtt-row mqtt-two">
    <label class="mqtt-field">Sender
      <input name="sender" list="mqtt-devices" autocomplete="off" maxlength="${MQTT_DEVICE_MAX}" placeholder="Sensor A">
    </label>
    <label class="mqtt-field">Receiver
      <input name="receiver" list="mqtt-devices" autocomplete="off" maxlength="${MQTT_DEVICE_MAX}" placeholder="Broker, Dashboard">
    </label>
  </div>
  <label class="mqtt-field">Rate
    <input name="rate" autocomplete="off" maxlength="${MQTT_RATE_MAX}" placeholder="every 10 s, on change, on boot">
  </label>
  <div class="mqtt-field">Payload
    <div class="mqtt-code"><div class="mqtt-gutter" aria-hidden="true"></div><textarea name="payload" spellcheck="false"
      maxlength="${MQTT_PAYLOAD_MAX}" rows="7" placeholder='{"temp": int16, "unit": "C"}'></textarea></div>
  </div>
  <div class="mqtt-status"><span class="mqtt-payload-status"></span><button type="button" class="mqtt-format">Format</button></div>
  <label class="mqtt-field">Notes
    <textarea name="notes" rows="2" maxlength="${MQTT_NOTES_MAX}"></textarea>
  </label>
  <div class="mqtt-conflicts" hidden></div>
  <div class="mqtt-error mqtt-save-error"></div>
  <div class="mqtt-actions">
    <span class="mqtt-hint">Ctrl+Enter saves · Esc cancels</span>
    <button type="button" class="mqtt-cancel">Cancel</button>
    <button type="button" class="mqtt-save">Save</button>
  </div>`;

/** The cards on the board. */
export function cardsOf(app) {
  return [...app.state.objects.values()].filter((o) => o.type === "mqtt");
}

function ensureDatalist(id) {
  let list = document.getElementById(id);
  if (!list) {
    list = document.createElement("datalist");
    list.id = id;
    document.body.append(list);
  }
  return list;
}

function fillDatalist(id, values) {
  const list = ensureDatalist(id);
  list.replaceChildren(
    ...values.map((v) => {
      const option = document.createElement("option");
      option.value = v;
      return option;
    }),
  );
}

/** Field values as they would be sent: one-line fields trimmed (the server trims them too). */
function normalized(values) {
  const out = { ...values };
  for (const f of ["topic", "sender", "receiver", "rate"]) out[f] = out[f].trim();
  return out;
}

export class MqttEditor {
  /**
   * `card`: an existing card to edit, or null to create one at board position `at`.
   */
  constructor(app, { card = null, at = null }) {
    this.app = app;
    this.id = card?.op_id ?? null;
    this.at = at;
    this.done = false;
    this.touched = new Set();
    const values = card ? Object.fromEntries(FIELDS.map((f) => [f, card[f]])) : emptyValues();
    this.base = { ...values };

    const el = document.createElement("div");
    el.className = "panel mqtt-editor";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", card ? "Edit MQTT message" : "New MQTT message");
    el.innerHTML = TEMPLATE;
    el.querySelector(".mqtt-title").textContent = card ? "Edit MQTT message" : "New MQTT message";
    this.el = el;
    this.inputs = Object.fromEntries(
      ["topic", "retain", "sender", "receiver", "rate", "payload", "notes"].map((f) => [f, el.querySelector(`[name=${f}]`)]),
    );
    this.qosButtons = [...el.querySelectorAll("[data-qos]")];
    this.setValues(values);

    // Keys stay inside the editor: the board's shortcuts mustn't fire while typing here.
    el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        this.cancel();
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.save();
      }
    });
    el.addEventListener("input", (e) => {
      const name = e.target.name;
      if (name) this.touched.add(name);
      this.refresh();
    });
    for (const button of this.qosButtons) {
      button.addEventListener("click", () => {
        this.touched.add("qos");
        this.setQos(Number(button.dataset.qos));
        this.refresh();
      });
    }
    el.querySelector(".mqtt-format").addEventListener("click", () => this.format());
    el.querySelector(".mqtt-cancel").addEventListener("click", () => this.cancel());
    el.querySelector(".mqtt-save").addEventListener("click", () => this.save());
    this.inputs.payload.addEventListener("scroll", () => this.syncGutter());

    fillDatalist("mqtt-devices", deviceNames(cardsOf(app)));
    fillDatalist("mqtt-topics", topics(cardsOf(app)));
    document.body.append(el);
    this.place();
    this.refresh();
    this.unwatch = app.onStateChange?.(() => this.onStateChange());
    setTimeout(() => this.inputs.topic.focus());
  }

  // ------------------------------------------------------------ values

  setValues(values) {
    for (const f of ["topic", "sender", "receiver", "rate", "payload", "notes"]) this.inputs[f].value = values[f];
    this.inputs.retain.checked = values.retain;
    this.setQos(values.qos);
  }

  setQos(qos) {
    this.qos = qos;
    for (const b of this.qosButtons) b.setAttribute("aria-checked", String(Number(b.dataset.qos) === qos));
  }

  values() {
    const v = Object.fromEntries(
      ["topic", "sender", "receiver", "rate", "payload", "notes"].map((f) => [f, this.inputs[f].value]),
    );
    return { ...v, qos: this.qos, retain: this.inputs.retain.checked };
  }

  /** Field-level problems that block saving. */
  problems() {
    const v = normalized(this.values());
    const out = {};
    const topic = topicError(v.topic);
    if (topic) out.topic = topic;
    if (!v.sender) out.sender = "required";
    if (!v.receiver) out.receiver = "required";
    return out;
  }

  // ------------------------------------------------------------ view

  place() {
    const { view, renderer } = this.app;
    const rect = renderer.base.getBoundingClientRect();
    const card = this.card();
    const [bx, by] = card ? [card.x + card.w, card.y] : [this.at.x, this.at.y];
    const [sx, sy] = view.toScreen(bx, by);
    const w = this.el.offsetWidth || 380;
    const h = this.el.offsetHeight || 520;
    const left = Math.min(Math.max(8, rect.left + sx + 12), window.innerWidth - w - 8);
    const top = Math.min(Math.max(64, rect.top + sy), window.innerHeight - h - 8);
    Object.assign(this.el.style, { left: `${Math.max(8, left)}px`, top: `${Math.max(8, top)}px` });
  }

  card() {
    return this.id === null ? null : this.app.state.objects.get(this.id);
  }

  refresh() {
    const problems = this.problems();
    const topicErr = this.el.querySelector('[data-for="topic"]');
    const topicTyped = this.inputs.topic.value.length > 0;
    topicErr.textContent = topicTyped && problems.topic ? problems.topic : "";
    this.el.querySelector(".mqtt-save").disabled = Object.keys(problems).length > 0;

    const analysis = analyzePayload(this.inputs.payload.value);
    const status = this.el.querySelector(".mqtt-payload-status");
    status.textContent = payloadStatus(analysis);
    status.dataset.kind = analysis.kind;
    this.el.querySelector(".mqtt-format").disabled = !analysis.lines;
    this.errorLine = analysis.kind === "invalid" ? analysis.error.line : null;
    this.renderGutter();
    this.renderConflicts();
  }

  renderGutter() {
    const lines = this.inputs.payload.value.split("\n").length;
    const gutter = this.el.querySelector(".mqtt-gutter");
    gutter.replaceChildren(
      ...Array.from({ length: Math.max(lines, 1) }, (_, i) => {
        const div = document.createElement("div");
        div.textContent = String(i + 1);
        if (i + 1 === this.errorLine) div.className = "error";
        return div;
      }),
    );
    this.syncGutter();
  }

  syncGutter() {
    this.el.querySelector(".mqtt-gutter").scrollTop = this.inputs.payload.scrollTop;
  }

  /** Other cards on the same topic that disagree with this one (as saved). */
  renderConflicts() {
    const box = this.el.querySelector(".mqtt-conflicts");
    const card = this.card();
    const list = card ? (findConflicts(cardsOf(this.app)).get(card.op_id) ?? []) : [];
    box.hidden = list.length === 0;
    box.replaceChildren();
    if (!list.length) return;
    const head = document.createElement("div");
    head.textContent = "⚠ Other cards use this topic differently:";
    box.append(head);
    for (const { op_id, diffs } of list) {
      const other = this.app.state.objects.get(op_id);
      if (!other) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "mqtt-conflict";
      button.textContent = `${other.sender}: ${diffs.join(", ")}`;
      button.title = "Show this card";
      button.addEventListener("click", () => this.showCard(other));
      box.append(button);
    }
  }

  showCard(card) {
    const { view, renderer } = this.app;
    const [sx, sy] = view.toScreen(card.x + card.w / 2, card.y + 60);
    view.panBy(renderer.width / 2 - sx, renderer.height / 2 - sy);
    renderer.invalidate();
  }

  format() {
    const formatted = formatPayload(this.inputs.payload.value);
    if (formatted === null) return;
    this.inputs.payload.value = formatted;
    this.touched.add("payload");
    this.refresh();
  }

  /** A remote op changed the board: follow the card, and take in remote edits of untouched fields. */
  onStateChange() {
    if (this.done) return;
    if (this.id !== null) {
      const card = this.card();
      if (!card) {
        toast("The MQTT card you were editing was removed");
        this.close();
        return;
      }
      for (const f of FIELDS) {
        if (this.touched.has(f) || card[f] === this.base[f]) continue;
        this.base[f] = card[f];
        if (f === "qos") this.setQos(card.qos);
        else if (f === "retain") this.inputs.retain.checked = card.retain;
        else this.inputs[f].value = card[f];
      }
    }
    fillDatalist("mqtt-devices", deviceNames(cardsOf(this.app)));
    fillDatalist("mqtt-topics", topics(cardsOf(this.app)));
    this.refresh();
  }

  // ------------------------------------------------------------ save / close

  async save() {
    if (this.done || this.saving) return;
    if (Object.keys(this.problems()).length) return;
    const v = normalized(this.values());
    let ack;
    let before = null;
    this.saving = true;
    if (this.id === null) {
      const { x, y } = this.at;
      ack = await this.app.net.request("mqtt", {
        x: round2(x),
        y: round2(y),
        w: MQTT_W_DEFAULT,
        ...v,
        color: this.app.style.color,
      });
    } else {
      const base = normalized(this.base);
      const changes = Object.fromEntries(FIELDS.filter((f) => v[f] !== base[f]).map((f) => [f, v[f]]));
      before = this.app.history.capture([this.id], Object.keys(changes));
      ack = Object.keys(changes).length
        ? await this.app.net.request("update", { op_ids: [this.id], ...changes })
        : {};
    }
    this.saving = false;
    if (ack.error) {
      this.el.querySelector(".mqtt-save-error").textContent = errorText(ack);
      return;
    }
    if (before) this.app.history.commit(before);
    else if (ack.op_id) this.app.history.create([ack.op_id]);
    this.close();
  }

  cancel() {
    this.close();
  }

  close() {
    if (this.done) return;
    this.done = true;
    this.unwatch?.();
    this.el.remove();
    if (current === this) current = null;
    this.app.renderer.invalidate();
  }
}

function emptyValues() {
  return { topic: "", qos: 0, retain: false, sender: "", receiver: "", rate: "", payload: "", notes: "" };
}

let current = null;

/** The open message editor, if any. */
export function openEditor() {
  return current && !current.done ? current : null;
}

/** Open the editor on a card (or, with `at`, for a new card). Replaces any open editor. */
export function editMqtt(app, opts) {
  openEditor()?.close();
  current = new MqttEditor(app, opts);
  return current;
}

export class MqttTool {
  constructor(app) {
    this.app = app;
    this.cursor = "crosshair";
  }

  down(e, [x, y]) {
    // With an editor open, a click on the board doesn't start another card.
    if (openEditor()) return;
    editMqtt(this.app, { at: { x, y } });
  }

  move() {}

  up() {}
}
