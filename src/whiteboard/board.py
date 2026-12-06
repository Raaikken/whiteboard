"""Board state, op application and the board registry (docs/design/03-board-and-op-log.md).

Every mutation goes through ``Board.apply`` under ``Board.lock``. ``seq`` is assigned there,
and create ops get ``op_id = seq`` (docs/adr/0003).
"""

from __future__ import annotations

import dataclasses
import itertools
import logging
import threading
import time
from array import array
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, ClassVar, Protocol

from . import protocol as p

if TYPE_CHECKING:
    from .storage import Storage, StoredBoard

log = logging.getLogger(__name__)

MAX_OBJECTS_PER_BOARD = 20_000
MAX_POINTS_PER_BOARD = 2_000_000
COMPACT_AFTER_OPS = 2_000
BOARD_IDLE_EVICT_S = 600.0
MAX_BOARDS_IN_MEMORY = 50
# Erased objects kept in memory so undo can restore them (docs/design/16-undo-redo.md).
TRASH_MAX_OBJECTS = 1_000
TRASH_MAX_POINTS = 100_000

# Presence colors, handed out round-robin per board (docs/design/07-cursors-presence.md).
USER_COLORS = (
    "#e03131", "#1971c2", "#2f9e44", "#f08c00", "#9c36b5", "#0c8599",
    "#e8590c", "#5c940d", "#c2255c", "#3b5bdb", "#087f5b", "#862e9c",
)  # fmt: skip

Payload = dict[str, Any]


class OpError(Exception):
    """An op was valid on the wire but cannot be applied to the current board state."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _flat(points: Iterable[Iterable[float]]) -> array:
    # float32 storage halves memory; precision is fine for 2-decimal coordinates.
    return array("f", itertools.chain.from_iterable(points))


def _pairs(points: array) -> list[list[float]]:
    return [
        [round(points[i], p.COORD_DECIMALS), round(points[i + 1], p.COORD_DECIMALS)]
        for i in range(0, len(points), 2)
    ]


@dataclass(eq=False)
class Stroke:
    type: ClassVar[str] = "stroke"
    op_id: int
    author: str
    color: str
    width: float
    points: array
    open: bool = True

    @property
    def n_points(self) -> int:
        return len(self.points) // 2

    def to_dict(self) -> Payload:
        return {
            "op_id": self.op_id,
            "type": self.type,
            "author": self.author,
            "color": self.color,
            "width": self.width,
            "points": _pairs(self.points),
            "open": self.open,
        }

    def copy(self) -> Stroke:
        return Stroke(
            self.op_id, self.author, self.color, self.width, array("f", self.points), self.open
        )

    @classmethod
    def from_dict(cls, d: Payload) -> Stroke:
        return cls(d["op_id"], d["author"], d["color"], d["width"], _flat(d["points"]), d["open"])


@dataclass(eq=False)
class Shape:
    type: ClassVar[str] = "shape"
    op_id: int
    author: str
    kind: str
    x1: float
    y1: float
    x2: float
    y2: float
    color: str
    width: float
    fill: str | None
    # Shapes saved before M6 have no label fields and load with these defaults.
    label: str = ""
    label_size: float = p.LABEL_SIZE_DEFAULT
    # Attached line ends (M10): {op_id, fx?, fy?} or None. Shapes saved before M10 have none.
    start: Payload | None = None
    end: Payload | None = None
    n_points: ClassVar[int] = 0

    @property
    def is_line(self) -> bool:
        return self.kind in p.LINE_KINDS

    def to_dict(self) -> Payload:
        return {
            "op_id": self.op_id,
            "type": self.type,
            "author": self.author,
            "kind": self.kind,
            "x1": self.x1,
            "y1": self.y1,
            "x2": self.x2,
            "y2": self.y2,
            "color": self.color,
            "width": self.width,
            "fill": self.fill,
            "label": self.label,
            "label_size": self.label_size,
            "start": self.start,
            "end": self.end,
        }

    def copy(self) -> Shape:
        return Shape(**{k: v for k, v in self.to_dict().items() if k != "type"})

    @classmethod
    def from_dict(cls, d: Payload) -> Shape:
        return cls(**{k: v for k, v in d.items() if k != "type"})


@dataclass(eq=False)
class Text:
    type: ClassVar[str] = "text"
    op_id: int
    author: str
    x: float
    y: float
    text: str
    size: float
    color: str
    n_points: ClassVar[int] = 0

    def to_dict(self) -> Payload:
        return {
            "op_id": self.op_id,
            "type": self.type,
            "author": self.author,
            "x": self.x,
            "y": self.y,
            "text": self.text,
            "size": self.size,
            "color": self.color,
        }

    def copy(self) -> Text:
        return Text(**{k: v for k, v in self.to_dict().items() if k != "type"})

    @classmethod
    def from_dict(cls, d: Payload) -> Text:
        return cls(**{k: v for k, v in d.items() if k != "type"})


@dataclass(eq=False)
class Mqtt:
    """An MQTT message card (docs/design/14-mqtt-message-card.md). Its height is the client's."""

    type: ClassVar[str] = "mqtt"
    op_id: int
    author: str
    x: float
    y: float
    w: float
    topic: str
    qos: int
    retain: bool
    sender: str
    receiver: str
    rate: str
    payload: str
    notes: str
    color: str
    n_points: ClassVar[int] = 0

    def to_dict(self) -> Payload:
        return {"type": self.type, **{f: getattr(self, f) for f in _MQTT_FIELDS}}

    def copy(self) -> Mqtt:
        return Mqtt(**{f: getattr(self, f) for f in _MQTT_FIELDS})

    @classmethod
    def from_dict(cls, d: Payload) -> Mqtt:
        return cls(**{k: v for k, v in d.items() if k != "type"})


_MQTT_FIELDS = (
    "op_id", "author", "x", "y", "w", "topic", "qos", "retain",
    "sender", "receiver", "rate", "payload", "notes", "color",
)  # fmt: skip

BoardObject = Stroke | Shape | Text | Mqtt

_OBJECT_TYPES: dict[str, Callable[[Payload], BoardObject]] = {
    "stroke": Stroke.from_dict,
    "shape": Shape.from_dict,
    "text": Text.from_dict,
    "mqtt": Mqtt.from_dict,
}


def object_from_dict(d: Payload) -> BoardObject:
    return _OBJECT_TYPES[d["type"]](d)


@dataclass
class Applied:
    """Result of ``Board.apply``: what to broadcast, what to ack, what to persist."""

    event: str
    payload: Payload
    ack: Payload
    backup: list[Payload] | None = None  # board contents before a `clear`


class OpSink(Protocol):
    """Where applied ops go to be persisted (``storage.Storage``)."""

    def has_capacity(self) -> bool: ...

    def enqueue(self, board_id: str, applied: Applied) -> None: ...


@dataclass
class Board:
    id: str
    seq: int = 0
    objects: dict[int, BoardObject] = field(default_factory=dict)
    clock: Callable[[], float] = time.monotonic
    sink: OpSink | None = None
    snapshot_seq: int = 0
    point_count: int = 0
    ops_since_snapshot: int = 0
    clients: set[str] = field(default_factory=set)
    users: dict[str, Payload] = field(default_factory=dict)  # author → {author, name, color}
    settings: dict[str, str] = field(default_factory=lambda: dict.fromkeys(p.SETTINGS_MAX_LEN, ""))
    last_active: float = 0.0
    lock: threading.RLock = field(default_factory=threading.RLock)

    def __post_init__(self) -> None:
        self.point_count = sum(o.n_points for o in self.objects.values())
        self.last_active = self.clock()
        self.reindex()

    def reindex(self) -> None:
        """Rebuild the target → attached lines index from the objects."""
        self.lines_at = {}
        for obj in self.objects.values():
            self._index(obj, add=True)

    # ------------------------------------------------------------ public API

    def apply(self, op: p.Op, author: str) -> Applied | None:
        """Validate ``op`` against the state, assign ``seq`` and mutate.

        Returns ``None`` for a no-op (nothing changed, no seq consumed).
        Raises ``OpError`` when the op is not allowed in the current state.
        """
        with self.lock:
            if self.sink is not None and not self.sink.has_capacity():
                raise OpError(p.SERVER_ERROR, "the server cannot save changes right now")
            prepared = self._prepare(op, author)
            if prepared is None:
                return None
            event, payload, creates = prepared
            backup = self._backup_before(event)
            erased = [self.objects[i] for i in payload["op_ids"]] if event == "erase" else []
            self.seq += 1
            payload["seq"] = self.seq
            payload["author"] = author
            if creates:
                payload["op_id"] = self.seq
            self._mutate(event, payload)
            if attached := self._follow(event, payload):
                payload["attached"] = attached
                self._apply_attached(attached)
            self._update_trash(event, erased)
            ack = {"seq": self.seq, "op_id": self.seq} if creates else {"seq": self.seq}
            if event == "restore":
                ack["op_ids"] = [o["op_id"] for o in payload["objects"]]
            applied = Applied(event, payload, ack, backup)
            if self.sink is not None:
                self.sink.enqueue(self.id, applied)
            return applied

    def autoclose(self, author: str) -> list[Applied]:
        """Close every stroke ``author`` still has open (on disconnect or leave)."""
        with self.lock:
            open_ids = [
                o.op_id
                for o in self.objects.values()
                if isinstance(o, Stroke) and o.open and o.author == author
            ]
            return [a for i in open_ids if (a := self.apply(p.StrokeEnd(op_id=i), author))]

    def snapshot(self) -> Payload:
        with self.lock:
            return {
                "board_id": self.id,
                "seq": self.seq,
                "objects": [o.to_dict() for o in self.objects.values()],
                "settings": dict(self.settings),
                "users": list(self.users.values()),
            }

    def add_user(self, author: str, name: str) -> Payload:
        """Register a connected user and give them the next presence color."""
        with self.lock:
            color = USER_COLORS[self._color_index % len(USER_COLORS)]
            self._color_index += 1
            user = {"author": author, "name": name, "color": color}
            self.users[author] = user
            return user

    def remove_user(self, author: str) -> None:
        with self.lock:
            self.users.pop(author, None)

    def replay(self, event: str, payload: Payload) -> None:
        """Re-apply a stored op (already validated when it was first applied)."""
        with self.lock:
            self._mutate(event, payload)
            self.seq = max(self.seq, payload["seq"])

    @classmethod
    def from_stored(
        cls,
        stored: StoredBoard,
        *,
        sink: OpSink | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> Board:
        """Rebuild a board from its snapshot plus the ops after it."""
        board = cls(
            stored.board_id,
            seq=stored.snapshot_seq,
            objects={o.op_id: o for o in map(object_from_dict, stored.objects)},
            clock=clock,
            snapshot_seq=stored.snapshot_seq,
        )
        board.settings.update({k: v for k, v in stored.settings.items() if k in p.SETTINGS_MAX_LEN})
        for event, payload in stored.ops:
            board.replay(event, payload)
        board.seq = max(board.seq, stored.last_seq)
        board.ops_since_snapshot = len(stored.ops)
        # Nobody is connected after a load, so no stroke can still be in progress.
        for obj in board.objects.values():
            if isinstance(obj, Stroke):
                obj.open = False
        board.sink = sink
        return board

    @property
    def needs_compaction(self) -> bool:
        return self.ops_since_snapshot > COMPACT_AFTER_OPS or self._compact_soon

    def compact(self, storage: Storage) -> None:
        """Persist the current state as a snapshot and drop the ops it covers."""
        with self.lock:
            seq = self.seq
            covered = self.ops_since_snapshot
            objects = [o.copy() for o in self.objects.values()]
            settings = dict(self.settings)
            self._compact_soon = False
        storage.write_snapshot(self.id, seq, [o.to_dict() for o in objects], settings)
        with self.lock:
            self.snapshot_seq = seq
            self.ops_since_snapshot -= covered
        log.debug("compacted board %s at seq %d (%d ops)", self.id, seq, covered)

    # ------------------------------------------------------------ internals

    _compact_soon: bool = field(default=False, init=False, repr=False)
    _color_index: int = field(default=0, init=False, repr=False)
    # op_id → erased object, oldest first. In memory only: lost on restart and eviction.
    trash: dict[int, BoardObject] = field(default_factory=dict, init=False, repr=False)
    trash_points: int = field(default=0, init=False, repr=False)

    def _update_trash(self, event: str, erased: list[BoardObject]) -> None:
        if event == "clear":
            self.trash.clear()
            self.trash_points = 0
            return
        for obj in erased:
            self.trash[obj.op_id] = obj
            self.trash_points += obj.n_points
        while self.trash and (
            len(self.trash) > TRASH_MAX_OBJECTS or self.trash_points > TRASH_MAX_POINTS
        ):
            oldest = next(iter(self.trash))
            self.trash_points -= self.trash.pop(oldest).n_points

    # ------------------------------------------------------------ attached lines (M10)

    lines_at: dict[int, set[int]] = field(default_factory=dict, init=False, repr=False)

    def _index(self, obj: BoardObject, *, add: bool) -> None:
        if not isinstance(obj, Shape):
            return
        for anchor in (obj.start, obj.end):
            if anchor is None:
                continue
            if add:
                self.lines_at.setdefault(anchor["op_id"], set()).add(obj.op_id)
            elif (lines := self.lines_at.get(anchor["op_id"])) is not None:
                lines.discard(obj.op_id)
                if not lines:
                    del self.lines_at[anchor["op_id"]]

    def _target(self, anchor: Payload | None) -> Shape | None:
        """The box shape an end is attached to, if it is on the board."""
        if anchor is None:
            return None
        obj = self.objects.get(anchor["op_id"])
        return obj if isinstance(obj, Shape) and not obj.is_line else None

    def _check_anchors(
        self, start: Payload | None, end: Payload | None, line_id: int | None
    ) -> None:
        for anchor in (start, end):
            if anchor is None:
                continue
            if anchor["op_id"] == line_id or self._target(anchor) is None:
                raise OpError(p.INVALID_PAYLOAD, "a line end can only attach to a box shape")
        if start is not None and end is not None and start["op_id"] == end["op_id"]:
            raise OpError(p.INVALID_PAYLOAD, "both ends can't attach to the same shape")

    def _line_coords(
        self,
        x1: float,
        y1: float,
        x2: float,
        y2: float,
        start: Payload | None,
        end: Payload | None,
    ) -> tuple[float, float, float, float]:
        """Endpoints of a line whose attached ends follow their targets (doc 17)."""
        a, b = self._target(start), self._target(end)
        ref_a = _reference(a, start) or (x1, y1)
        ref_b = _reference(b, end) or (x2, y2)
        if a is not None:
            x1, y1 = _anchor_point(a, start, ref_b)
        if b is not None:
            x2, y2 = _anchor_point(b, end, ref_a)
        return x1, y1, x2, y2

    def _follow(self, event: str, payload: Payload) -> list[Payload]:
        """Lines whose ends must follow after ``payload`` was applied: their new state."""
        lines: set[int] = set()
        detach: set[int] = set()
        if event == "update":
            ids = set(payload["op_ids"])
            moved = bool(payload.get("dx") or payload.get("dy"))
            reshaped = moved or "x1" in payload
            for op_id in ids:
                obj = self.objects.get(op_id)
                if not isinstance(obj, Shape):
                    continue
                if not obj.is_line:
                    if reshaped:
                        lines |= self.lines_at.get(op_id, set())
                elif obj.start or obj.end:
                    lines.add(op_id)
                    if moved:
                        detach.add(op_id)  # moved on its own: ends whose target stays detach
        elif event == "restore":
            ids = {d["op_id"] for d in payload["objects"]}
            for op_id in ids:
                lines |= self.lines_at.get(op_id, set())
                obj = self.objects.get(op_id)
                if isinstance(obj, Shape) and obj.is_line and (obj.start or obj.end):
                    lines.add(op_id)
        else:
            return []
        out = []
        for op_id in sorted(lines):
            line = self.objects.get(op_id)
            if not isinstance(line, Shape) or not line.is_line:
                continue
            start, end = line.start, line.end
            if op_id in detach:
                start = start if start is None or start["op_id"] in ids else None
                end = end if end is None or end["op_id"] in ids else None
            coords = self._line_coords(line.x1, line.y1, line.x2, line.y2, start, end)
            if coords == (line.x1, line.y1, line.x2, line.y2) and (start, end) == (
                line.start,
                line.end,
            ):
                continue
            x1, y1, x2, y2 = coords
            out.append(
                {"op_id": op_id, "x1": x1, "y1": y1, "x2": x2, "y2": y2, "start": start, "end": end}
            )
        return out

    def _apply_attached(self, entries: Iterable[Payload]) -> None:
        for e in entries:
            line = self.objects.get(e["op_id"])
            if not isinstance(line, Shape):
                continue
            self._index(line, add=False)
            line.x1, line.y1, line.x2, line.y2 = e["x1"], e["y1"], e["x2"], e["y2"]
            line.start, line.end = e["start"], e["end"]
            self._index(line, add=True)

    def _prepare_restore(self, op: p.Restore) -> tuple[str, Payload, bool] | None:
        found = [self.trash[i] for i in op.op_ids if i in self.trash and i not in self.objects]
        if not found:
            if any(i in self.objects for i in op.op_ids):
                return None  # already back (someone else restored it)
            raise OpError(p.NOT_RESTORABLE, "that can no longer be restored")
        if len(self.objects) + len(found) > MAX_OBJECTS_PER_BOARD:
            raise OpError(p.BOARD_FULL, f"a board holds at most {MAX_OBJECTS_PER_BOARD} objects")
        self._check_point_budget(sum(o.n_points for o in found))
        objects = [o.to_dict() for o in sorted(found, key=lambda o: o.op_id)]
        for d in objects:
            if d["type"] == "stroke":
                d["open"] = False  # a stroke erased mid-draw comes back finished
        return "restore", {"objects": objects}, False

    def _restore(self, objects: list[BoardObject]) -> None:
        """Put objects back at their z-order position, which is op_id order."""
        for obj in objects:
            if (old := self.trash.pop(obj.op_id, None)) is not None:
                self.trash_points -= old.n_points
            self.point_count += obj.n_points
            self._index(obj, add=True)
        last = next(reversed(self.objects), 0)
        if all(o.op_id > last for o in objects):
            self.objects.update((o.op_id, o) for o in objects)
            return
        merged = [*self.objects.values(), *objects]
        merged.sort(key=lambda o: o.op_id)
        self.objects = {o.op_id: o for o in merged}

    def _backup_before(self, event: str) -> list[Payload] | None:
        # Keep what a `clear` removes, so an accidental clear can be restored once
        # (docs/design/08-erase-clear-undo.md).
        if event == "clear" and self.objects:
            return [o.to_dict() for o in self.objects.values()]
        return None

    def _prepare(self, op: p.Op, author: str) -> tuple[str, Payload, bool] | None:
        match op:
            case p.StrokeStart():
                self._check_new_object(len(op.points))
                payload = {
                    "phase": "start",
                    "color": op.color,
                    "width": op.width,
                    "points": [list(pt) for pt in op.points],
                }
                return "stroke", payload, True
            case p.StrokeAppend():
                stroke = self._own_open_stroke(op.op_id, author)
                if stroke.n_points + len(op.points) > p.MAX_POINTS_PER_STROKE:
                    raise OpError(
                        p.TOO_LARGE, f"a stroke has at most {p.MAX_POINTS_PER_STROKE} points"
                    )
                self._check_point_budget(len(op.points))
                payload = {
                    "phase": "append",
                    "op_id": op.op_id,
                    "points": [list(pt) for pt in op.points],
                }
                return "stroke", payload, False
            case p.StrokeEnd():
                stroke = self._stroke(op.op_id)
                if stroke.author != author:
                    raise OpError(p.NOT_OWNER, "only the author can end a stroke")
                if not stroke.open:
                    return None  # idempotent
                return "stroke", {"phase": "end", "op_id": op.op_id}, False
            case p.Shape():
                self._check_new_object(0)
                self._check_anchors(op.start, op.end, line_id=None)
                x1, y1, x2, y2 = self._line_coords(op.x1, op.y1, op.x2, op.y2, op.start, op.end)
                payload = {
                    "kind": op.kind,
                    "x1": x1,
                    "y1": y1,
                    "x2": x2,
                    "y2": y2,
                    "color": op.color,
                    "width": op.width,
                    "fill": op.fill,
                    "label": op.label,
                    "label_size": op.label_size,
                    "start": op.start,
                    "end": op.end,
                }
                return "shape", payload, True
            case p.Text():
                self._check_new_object(0)
                payload = {
                    "x": op.x,
                    "y": op.y,
                    "text": op.text,
                    "size": op.size,
                    "color": op.color,
                }
                return "text", payload, True
            case p.Mqtt():
                self._check_new_object(0)
                return "mqtt", dataclasses.asdict(op), True
            case p.Restore():
                return self._prepare_restore(op)
            case p.Erase():
                existing = [i for i in op.op_ids if i in self.objects]
                if not existing:
                    return None
                return "erase", {"op_ids": existing}, False
            case p.Clear():
                return "clear", {}, False
            case p.Update():
                return self._prepare_update(op)
            case p.Settings():
                changed = {k: v for k, v in op.props.items() if self.settings.get(k) != v}
                return ("settings", changed, False) if changed else None
        raise TypeError(f"unsupported op {op!r}")

    def _prepare_update(self, op: p.Update) -> tuple[str, Payload, bool] | None:
        targets = [self.objects[i] for i in op.op_ids if i in self.objects]
        if not targets:
            return None
        if any(isinstance(o, Stroke) and o.open for o in targets):
            raise OpError(p.OBJECT_OPEN, "someone is still drawing that stroke")
        single = p.SINGLE_TARGET_PROPS & op.props.keys()
        if single and not single <= UPDATABLE[type(targets[0])]:
            missing = ", ".join(sorted(single - UPDATABLE[type(targets[0])]))
            raise OpError(p.INVALID_PAYLOAD, f"a {targets[0].type} object has no {missing}")
        if "kind" in op.props:
            to_box = op.props["kind"] in p.BOX_KINDS
            if any(isinstance(o, Shape) and (o.kind in p.BOX_KINDS) != to_box for o in targets):
                raise OpError(
                    p.INVALID_PAYLOAD, "a shape can't change between a box kind and a line kind"
                )
        if p.ENDS[0] in op.props or p.ENDS[1] in op.props:
            line = targets[0]
            if not (isinstance(line, Shape) and line.is_line):
                raise OpError(p.INVALID_PAYLOAD, "only lines and arrows can be attached")
            self._check_anchors(
                op.props.get("start", line.start), op.props.get("end", line.end), line.op_id
            )
        if (op.dx or op.dy) and not all(_fits_after_move(o, op.dx, op.dy) for o in targets):
            raise OpError(p.INVALID_PAYLOAD, "that move would leave the board")
        payload = {"op_ids": [o.op_id for o in targets], "dx": op.dx, "dy": op.dy, **op.props}
        return "update", payload, False

    def _mutate(self, event: str, payload: Payload) -> None:
        match event:
            case "stroke":
                self._mutate_stroke(payload)
            case "shape":
                self._add(Shape.from_dict(_object_fields(payload)))
            case "text":
                self._add(Text.from_dict(_object_fields(payload)))
            case "mqtt":
                self._add(Mqtt.from_dict(_object_fields(payload)))
            case "erase":
                for op_id in payload["op_ids"]:
                    obj = self.objects.pop(op_id, None)
                    if obj is not None:
                        self.point_count -= obj.n_points
                        # A line leaves the index; an erased target stays in it, so its lines
                        # re-attach if it is restored.
                        self._index(obj, add=False)
            case "restore":
                self._restore([object_from_dict(d) for d in payload["objects"]])
                self._apply_attached(payload.get("attached", ()))
            case "clear":
                self.objects.clear()
                self.lines_at.clear()
                self.point_count = 0
                self._compact_soon = True
            case "settings":
                for key in p.SETTINGS_MAX_LEN.keys() & payload.keys():
                    self.settings[key] = payload[key]
            case "update":
                for op_id in payload["op_ids"]:
                    obj = self.objects.get(op_id)
                    if obj is not None:
                        self._index(obj, add=False)
                        _update_object(obj, payload)
                        self._index(obj, add=True)
                self._apply_attached(payload.get("attached", ()))
            case _:
                raise ValueError(f"unknown event {event!r}")
        self.ops_since_snapshot += 1

    def _add(self, obj: BoardObject) -> None:
        self.objects[obj.op_id] = obj
        self.point_count += obj.n_points
        self._index(obj, add=True)

    def _mutate_stroke(self, payload: Payload) -> None:
        phase = payload["phase"]
        if phase == "start":
            stroke = Stroke(
                op_id=payload["op_id"],
                author=payload["author"],
                color=payload["color"],
                width=payload["width"],
                points=_flat(payload["points"]),
            )
            self.objects[stroke.op_id] = stroke
            self.point_count += stroke.n_points
            return
        stroke = self.objects.get(payload["op_id"])
        if not isinstance(stroke, Stroke):
            return  # replay of an op whose object is already gone
        if phase == "append":
            stroke.points.extend(_flat(payload["points"]))
            self.point_count += len(payload["points"])
        elif phase == "end":
            stroke.open = False

    def _stroke(self, op_id: int) -> Stroke:
        obj = self.objects.get(op_id)
        if not isinstance(obj, Stroke):
            raise OpError(p.UNKNOWN_OBJECT, f"no stroke with op_id {op_id}")
        return obj

    def _own_open_stroke(self, op_id: int, author: str) -> Stroke:
        stroke = self._stroke(op_id)
        if stroke.author != author:
            raise OpError(p.NOT_OWNER, "only the author can extend a stroke")
        if not stroke.open:
            raise OpError(p.STROKE_CLOSED, "the stroke has already ended")
        return stroke

    def _check_new_object(self, n_points: int) -> None:
        if len(self.objects) >= MAX_OBJECTS_PER_BOARD:
            raise OpError(p.BOARD_FULL, f"a board holds at most {MAX_OBJECTS_PER_BOARD} objects")
        self._check_point_budget(n_points)

    def _check_point_budget(self, n_points: int) -> None:
        if self.point_count + n_points > MAX_POINTS_PER_BOARD:
            raise OpError(p.BOARD_FULL, f"a board holds at most {MAX_POINTS_PER_BOARD} points")


# Which `update` properties each object type has (docs/design/02-protocol.md).
UPDATABLE: dict[type, frozenset[str]] = {
    Stroke: frozenset({"color", "width"}),
    Shape: frozenset(
        {"color", "width", "fill", "label", "label_size", "kind", *p.GEOMETRY, *p.ENDS}
    ),
    Text: frozenset({"color", "size", "text"}),
    Mqtt: frozenset({"color", "qos", "retain", "w", *p.MQTT_TEXT_FIELDS}),
}


def _box(shape: Shape) -> tuple[float, float, float, float]:
    return (
        min(shape.x1, shape.x2),
        min(shape.y1, shape.y2),
        max(shape.x1, shape.x2),
        max(shape.y1, shape.y2),
    )


def _reference(target: Shape | None, anchor: Payload | None) -> tuple[float, float] | None:
    """Where an attached end points from: its fixed point, or its target's center."""
    if target is None or anchor is None:
        return None
    x0, y0, x1, y1 = _box(target)
    if "fx" in anchor:
        return x0 + anchor["fx"] * (x1 - x0), y0 + anchor["fy"] * (y1 - y0)
    return (x0 + x1) / 2, (y0 + y1) / 2


def _anchor_point(
    target: Shape, anchor: Payload, toward: tuple[float, float]
) -> tuple[float, float]:
    """A fixed end's point, or where the ray from the center to ``toward`` leaves the box.

    Clients refine floating ends to the shape's real outline when drawing.
    """
    x0, y0, x1, y1 = _box(target)
    if "fx" in anchor:
        x, y = x0 + anchor["fx"] * (x1 - x0), y0 + anchor["fy"] * (y1 - y0)
    else:
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        tx, ty = toward
        dx, dy = tx - cx, ty - cy
        if x0 <= tx <= x1 and y0 <= ty <= y1:
            x, y = cx, cy  # the other end is inside the box
        else:
            sx = (x1 - x0) / 2 / abs(dx) if dx else float("inf")
            sy = (y1 - y0) / 2 / abs(dy) if dy else float("inf")
            s = min(sx, sy)
            x, y = cx + dx * s, cy + dy * s
    return round(x, p.COORD_DECIMALS), round(y, p.COORD_DECIMALS)


def _bounds(obj: BoardObject) -> tuple[float, float, float, float]:
    if isinstance(obj, Stroke):
        xs, ys = obj.points[0::2], obj.points[1::2]
        return min(xs), min(ys), max(xs), max(ys)
    if isinstance(obj, Shape):
        return min(obj.x1, obj.x2), min(obj.y1, obj.y2), max(obj.x1, obj.x2), max(obj.y1, obj.y2)
    if isinstance(obj, Mqtt):
        return obj.x, obj.y, obj.x + obj.w, obj.y  # the height is far below COORD_MAX
    return obj.x, obj.y, obj.x, obj.y


def _fits_after_move(obj: BoardObject, dx: float, dy: float) -> bool:
    x0, y0, x1, y1 = _bounds(obj)
    lim = p.COORD_MAX
    return -lim <= x0 + dx and x1 + dx <= lim and -lim <= y0 + dy and y1 + dy <= lim


def _move(value: float, delta: float) -> float:
    return round(value + delta, p.COORD_DECIMALS)


def _update_object(obj: BoardObject, payload: Payload) -> None:
    dx, dy = payload.get("dx", 0), payload.get("dy", 0)
    if dx or dy:
        if isinstance(obj, Stroke):
            points = obj.points
            for i in range(0, len(points), 2):
                points[i] += dx
                points[i + 1] += dy
        elif isinstance(obj, Shape):
            obj.x1, obj.x2 = _move(obj.x1, dx), _move(obj.x2, dx)
            obj.y1, obj.y2 = _move(obj.y1, dy), _move(obj.y2, dy)
        else:
            obj.x, obj.y = _move(obj.x, dx), _move(obj.y, dy)
    for prop in UPDATABLE[type(obj)] & payload.keys():
        setattr(obj, prop, payload[prop])


def _object_fields(payload: Payload) -> Payload:
    """An object's fields from its create-op payload (drops ``seq``)."""
    return {k: v for k, v in payload.items() if k != "seq"}


class BoardRegistry:
    """The in-memory boards. Lock order: registry lock, then a board lock."""

    def __init__(
        self,
        storage: Storage | None = None,
        clock: Callable[[], float] = time.monotonic,
        *,
        max_boards: int | None = None,
        idle_evict_s: float | None = None,
    ) -> None:
        self._boards: dict[str, Board] = {}
        self._lock = threading.Lock()
        self._storage = storage
        self._clock = clock
        self._max_boards = max_boards
        self._idle_evict_s = idle_evict_s

    @property
    def max_boards(self) -> int:
        return self._max_boards if self._max_boards is not None else MAX_BOARDS_IN_MEMORY

    @property
    def idle_evict_s(self) -> float:
        return self._idle_evict_s if self._idle_evict_s is not None else BOARD_IDLE_EVICT_S

    def acquire(self, board_id: str, sid: str) -> Board:
        """Get (or load, or create) a board and register ``sid`` as connected to it.

        Raises ``OpError(board_full)`` if too many boards are in memory and none is idle.
        """
        with self._lock:
            board = self._boards.get(board_id)
            if board is None:
                if len(self._boards) >= self.max_boards and not self._evict_lru_locked():
                    raise OpError(p.BOARD_FULL, "the server has too many active boards")
                board = self._load(board_id)
                self._boards[board_id] = board
            with board.lock:
                board.clients.add(sid)
                board.last_active = self._clock()
            return board

    def release(self, board: Board, sid: str) -> None:
        with board.lock:
            board.clients.discard(sid)
            board.last_active = self._clock()

    def get(self, board_id: str) -> Board | None:
        with self._lock:
            return self._boards.get(board_id)

    def maintain(self) -> None:
        """Compact boards that need it and evict idle ones. Runs on the flusher thread."""
        if self._storage is None:
            return
        with self._lock:
            boards = list(self._boards.values())
        for board in boards:
            if board.needs_compaction:
                self._storage.flush()
                board.compact(self._storage)
        now = self._clock()
        with self._lock:
            for board in list(self._boards.values()):
                with board.lock:
                    idle = not board.clients and now - board.last_active >= self.idle_evict_s
                if idle:
                    self._evict_locked(board)

    def __len__(self) -> int:
        with self._lock:
            return len(self._boards)

    def _load(self, board_id: str) -> Board:
        stored = self._storage.load_board(board_id) if self._storage is not None else None
        if stored is None:
            return Board(board_id, clock=self._clock, sink=self._storage)
        return Board.from_stored(stored, sink=self._storage, clock=self._clock)

    def _evict_lru_locked(self) -> bool:
        idle = [b for b in self._boards.values() if not b.clients]
        if not idle:
            return False
        self._evict_locked(min(idle, key=lambda b: b.last_active))
        return True

    def _evict_locked(self, board: Board) -> None:
        # Holding the registry lock means nobody can reload the board until its state is saved.
        if self._storage is not None and board.ops_since_snapshot:
            self._storage.flush()
            board.compact(self._storage)
        del self._boards[board.id]
        log.debug("evicted board %s", board.id)
