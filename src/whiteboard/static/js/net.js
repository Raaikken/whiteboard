// Socket.IO connection, join/rejoin and the ordered op stream
// (docs/design/02-protocol.md, 05-join-and-sync.md).

export const OP_EVENTS = ["stroke", "shape", "text", "mqtt", "erase", "restore", "clear", "update", "settings"];
const ACK_TIMEOUT_MS = 10_000;

export class Net {
  /**
   * @param {object} opts
   * @param {string} opts.boardId
   * @param {number} opts.version
   * @param {() => string} opts.name
   * @param {(snapshot: object) => void} opts.onSnapshot
   * @param {(event: string, op: object) => void} opts.onOp
   * @param {(event: string, payload: object) => void} [opts.onEvent]
   * @param {(err: object) => void} opts.onError
   * @param {(state: string) => void} opts.onStatus
   */
  constructor(opts) {
    this.opts = opts;
    this.syncing = true;
    // `io` is the global from the vendored socket.io.min.js.
    this.socket = io({ reconnectionDelayMax: 3000 });
    const s = this.socket;
    s.on("connect", () => {
      opts.onStatus("online");
      this.join();
    });
    s.on("disconnect", () => {
      this.syncing = true;
      opts.onStatus("offline");
    });
    s.on("connect_error", () => opts.onStatus("offline"));
    s.on("snapshot", (snapshot) => {
      this.syncing = false;
      opts.onSnapshot(snapshot);
    });
    for (const event of OP_EVENTS) {
      s.on(event, (op) => {
        // Ops that arrive before the (re)join snapshot are already in it.
        if (!this.syncing) opts.onOp(event, op);
      });
    }
    s.on("error", (err) => opts.onError(err));
  }

  get connected() {
    return this.socket.connected && !this.syncing;
  }

  /** Listen for a non-op server event (presence, cursor, ...). */
  on(event, handler) {
    this.socket.on(event, handler);
  }

  join() {
    this.syncing = true;
    this.socket.emit("join", {
      v: this.opts.version,
      board_id: this.opts.boardId,
      name: this.opts.name(),
    });
  }

  /** Emit and resolve with the server's ack (which may be {error, message}). */
  request(event, payload) {
    this.pending = (this.pending || 0) + 1; // requests awaiting an ack (tests wait for 0)
    return this.socket
      .timeout(ACK_TIMEOUT_MS)
      .emitWithAck(event, payload)
      .catch(() => ({ error: "timeout", message: "the server did not answer" }))
      .finally(() => {
        this.pending--;
      });
  }

  /** Fire and forget. */
  send(event, payload) {
    this.socket.emit(event, payload);
  }
}
