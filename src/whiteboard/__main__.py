"""Command line: ``python -m whiteboard [serve|vacuum|restore-clear BOARD]``.

See docs/design/10-deployment-pi.md and 08-erase-clear-undo.md.
"""

from __future__ import annotations

import argparse
import contextlib
import logging
import os
import signal
import socket
import sys
from types import FrameType

from werkzeug.serving import WSGIRequestHandler

from . import create_app, protocol, shutdown, socketio
from .board import Board, object_from_dict
from .config import Config, ConfigError
from .storage import Storage, StorageError

log = logging.getLogger("whiteboard")


class NoDelayRequestHandler(WSGIRequestHandler):
    """Werkzeug's handler with Nagle's algorithm off.

    The server often writes two small WebSocket frames back to back (an op's broadcast,
    then its ack). With Nagle on, the second waits for the peer's delayed ACK: ~40 ms
    added to every round trip.
    """

    def setup(self) -> None:
        super().setup()
        with contextlib.suppress(OSError):  # not a TCP socket
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

    def handle_one_request(self) -> None:
        super().handle_one_request()
        # After a WebSocket session the connection is done. Without this, keep-alive would
        # parse any frames still in flight as HTTP and log a "Bad request" error for each.
        headers = getattr(self, "headers", None)
        if headers is not None and headers.get("Upgrade", "").lower() == "websocket":
            self.close_connection = True


def _exit_on_sigterm(signum: int, frame: FrameType | None) -> None:
    # Python's default SIGTERM handler skips cleanup. Raising SystemExit lets the
    # `finally` below run the shutdown flush (docs/adr/0004).
    raise SystemExit(0)


def _setup_logging(level: str) -> None:
    # Logs go to stderr, which journald or Docker collects. Never to files.
    logging.basicConfig(
        level=level, format="%(levelname)s %(name)s: %(message)s", stream=sys.stderr
    )
    # Werkzeug logs every request (including Socket.IO polls) at INFO; only show them in DEBUG.
    if level != "DEBUG":
        logging.getLogger("werkzeug").setLevel(logging.WARNING)


def serve(config: Config) -> None:
    signal.signal(signal.SIGTERM, _exit_on_sigterm)
    app = create_app(config)
    log.info("starting on %s:%d (db %s)", config.host, config.port, config.db_path)
    try:
        # Werkzeug's threaded server is acceptable on a trusted LAN (docs/adr/0001).
        socketio.run(
            app,
            host=config.host,
            port=config.port,
            allow_unsafe_werkzeug=True,
            log_output=config.log_level == "DEBUG",
            request_handler=NoDelayRequestHandler,
        )
    finally:
        log.info("shutting down")
        shutdown(app)


def vacuum(config: Config) -> None:
    """Reclaim disk space. Run while the server is stopped."""
    storage = Storage(config.db_path)
    storage.open()
    try:
        storage.vacuum()
    finally:
        storage.close()
    log.info("vacuumed %s", config.db_path)


def restore_clear(config: Config, board_id: str) -> None:
    """Put back what the last `clear` removed, under anything drawn since.

    Run while the server is stopped: a running server would overwrite the result.
    """
    storage = Storage(config.db_path)
    storage.open()
    try:
        backup = storage.load_clear_backup(board_id)
        stored = storage.load_board(board_id)
        if backup is None or stored is None:
            raise StorageError(f"board {board_id!r} has no clear backup")
        board = Board.from_stored(stored)
        current = list(board.objects.values())
        restored = [object_from_dict(d) for d in backup[1] if d["op_id"] not in board.objects]
        board.objects = {o.op_id: o for o in [*restored, *current]}
        board.compact(storage)
        storage.delete_clear_backup(board_id)
    finally:
        storage.close()
    log.info("restored %d object(s) on board %s", len(restored), board_id)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m whiteboard")
    commands = parser.add_subparsers(dest="command")
    commands.add_parser("serve", help="run the server (default)")
    commands.add_parser("vacuum", help="reclaim database space (server stopped)")
    restore = commands.add_parser(
        "restore-clear", help="undo the last clear of a board (server stopped)"
    )
    restore.add_argument("board_id")
    args = parser.parse_args(argv)
    if args.command == "restore-clear" and not protocol.is_valid_board_id(args.board_id):
        parser.error(f"invalid board id {args.board_id!r}")
    try:
        config = Config.from_env(os.environ)
    except ConfigError as e:
        logging.basicConfig()
        log.error("%s", e)
        return 2
    _setup_logging(config.log_level)
    try:
        if args.command == "vacuum":
            vacuum(config)
        elif args.command == "restore-clear":
            restore_clear(config, args.board_id)
        else:
            serve(config)
    except StorageError as e:
        log.error("%s", e)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
