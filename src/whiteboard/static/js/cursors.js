// Presence and remote cursors (docs/design/07-cursors-presence.md).
// Cursors are ephemeral: sent at most 20/s and only after moving ≥ 1 screen px, coalesced
// by the server, hidden after 5 s without an update, and never persisted.

const SEND_MS = 50;
const STALE_MS = 5000;
const MAX_AVATARS = 8;

export class Presence {
  constructor(app) {
    this.app = app;
    this.users = new Map(); // author → {author, name, color}
    this.cursors = new Map(); // author → {x, y, ts}
    this.you = null;
    this.lastSent = null; // [x, y] board coords
    this.lastSentAt = 0;
    this.pending = null;
    this.timer = null;
    this.el = document.getElementById("users");

    // The server coalesces cursors: one message per board every ~50 ms with the latest
    // position of each author who moved (our own included, which we skip).
    app.net.on("cursors", ({ c }) => {
      if (app.net.syncing) return;
      const ts = performance.now();
      for (const [author, x, y] of c) {
        if (author === this.you || !this.users.has(author)) continue;
        this.cursors.set(author, { x, y, ts });
      }
      app.renderer.invalidateOverlay();
    });
    app.net.on("presence", (p) => {
      if (app.net.syncing) return; // the next snapshot carries the user list
      if (p.joined) this.users.set(p.joined.author, p.joined);
      if (p.left) {
        this.users.delete(p.left);
        this.cursors.delete(p.left);
      }
      this.render();
      app.renderer.invalidateOverlay();
    });
    app.renderer.overlayLayers.push({ drawScreen: (ctx, view) => this.draw(ctx, view) });
    // Repaint now and then so stale cursors disappear even when nothing else changes.
    setInterval(() => {
      if (this.cursors.size) app.renderer.invalidateOverlay();
    }, 1000);
  }

  load(snapshot) {
    this.you = snapshot.you;
    this.users = new Map(snapshot.users.map((u) => [u.author, u]));
    this.cursors.clear();
    this.render();
  }

  get me() {
    return this.users.get(this.you);
  }

  /** Called with the pointer's board position on every pointer move. */
  pointer(pos) {
    this.pending = pos;
    if (this.timer) return;
    const wait = Math.max(0, this.lastSentAt + SEND_MS - performance.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }

  flush() {
    const pos = this.pending;
    if (!pos || !this.app.net.connected) return;
    const scale = this.app.view.scale;
    if (this.lastSent) {
      const moved = Math.hypot(pos[0] - this.lastSent[0], pos[1] - this.lastSent[1]) * scale;
      if (moved < 1) return;
    }
    const round2 = (v) => Math.round(v * 100) / 100;
    this.app.net.send("cursor", { x: round2(pos[0]), y: round2(pos[1]) });
    this.lastSent = pos;
    this.lastSentAt = performance.now();
  }

  draw(ctx, view) {
    const now = performance.now();
    for (const [author, c] of this.cursors) {
      if (now - c.ts > STALE_MS) continue;
      const user = this.users.get(author);
      if (!user) continue;
      const [sx, sy] = view.toScreen(c.x, c.y);
      ctx.save();
      ctx.translate(sx, sy);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 16);
      ctx.lineTo(4.5, 12);
      ctx.lineTo(8, 19);
      ctx.lineTo(10.5, 18);
      ctx.lineTo(7, 11);
      ctx.lineTo(12, 11);
      ctx.closePath();
      ctx.fillStyle = user.color;
      ctx.fill();
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      const label = displayName(user);
      ctx.font = "12px system-ui, sans-serif";
      const w = ctx.measureText(label).width + 10;
      ctx.fillStyle = user.color;
      ctx.beginPath();
      ctx.roundRect(12, 18, w, 18, 4);
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.textBaseline = "middle";
      ctx.fillText(label, 17, 27);
      ctx.restore();
    }
  }

  /** The avatars in the status bar. */
  render() {
    const users = [...this.users.values()].sort((a, b) =>
      a.author === this.you ? -1 : b.author === this.you ? 1 : 0,
    );
    this.el.replaceChildren(
      ...users.slice(0, MAX_AVATARS).map((u) => {
        const dot = document.createElement("span");
        dot.className = "avatar";
        dot.style.background = u.color;
        dot.textContent = displayName(u).slice(0, 1).toUpperCase();
        dot.title = u.author === this.you ? `${displayName(u)} (you)` : displayName(u);
        return dot;
      }),
    );
    if (users.length > MAX_AVATARS) {
      const more = document.createElement("span");
      more.className = "avatar more";
      more.textContent = `+${users.length - MAX_AVATARS}`;
      this.el.append(more);
    }
    this.el.title = `${users.length} on this board`;
  }
}

export function displayName(user) {
  return user.name || "Guest";
}
