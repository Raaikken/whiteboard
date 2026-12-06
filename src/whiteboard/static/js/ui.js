// Small DOM helpers: toasts, banner, connection status.

const toasts = document.getElementById("toasts");
const banner = document.getElementById("banner");
const conn = document.getElementById("conn");

export function toast(message, ms = 3500) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  toasts.append(el);
  setTimeout(() => el.remove(), ms);
}

export function setStatus(state) {
  conn.dataset.state = state;
  conn.textContent = state;
  banner.hidden = state === "online";
}

export const ERROR_TEXT = {
  invalid_payload: "The server rejected that change.",
  too_large: "That change is too large.",
  not_joined: "Not connected to the board yet.",
  unknown_object: "That object no longer exists.",
  not_owner: "That stroke belongs to someone else.",
  stroke_closed: "That stroke has already ended.",
  object_open: "Someone is still drawing that stroke.",
  not_restorable: "That can no longer be brought back.",
  board_full: "This board is full.",
  rate_limited: "Slow down a little.",
  protocol_version: "This page is out of date. Please reload.",
  server_error: "The server had a problem saving changes.",
  timeout: "The server did not answer.",
};

export function errorText(err) {
  return ERROR_TEXT[err.code || err.error] || err.message || "Something went wrong.";
}
