"""Payload schemas and validation; source of truth for the protocol.

Keep docs/design/02-protocol.md in sync with this module. Every ``parse_*`` function
takes the raw Socket.IO payload and returns a frozen dataclass or raises ``ProtocolError``.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

PROTOCOL_VERSION = 6

MAX_POINTS_PER_BATCH = 256
MAX_POINTS_PER_STROKE = 10_000
MAX_TEXT_LEN = 2_000
MAX_LABEL_LEN = 500
# MQTT message cards (docs/design/14-mqtt-message-card.md).
MQTT_TOPIC_MAX = 256
MQTT_DEVICE_MAX = 128
MQTT_RATE_MAX = 64
MQTT_NOTES_MAX = 1_000
MQTT_PAYLOAD_MAX = 8_000
MQTT_W_MIN, MQTT_W_MAX = 160.0, 1_200.0
MQTT_W_DEFAULT = 320.0
# Board settings (docs/design/15-asyncapi.md): name → max length; "" means unset.
SETTINGS_MAX_LEN = {"asyncapi_version": 32}
MAX_NAME_LEN = 32
MAX_ERASE_IDS = 500
MAX_RESTORE_IDS = 500
MAX_UPDATE_IDS = 500
COORD_MAX = 1_000_000.0
WIDTH_MIN, WIDTH_MAX = 0.5, 200.0
TEXT_SIZE_MIN, TEXT_SIZE_MAX = 6.0, 400.0
LABEL_SIZE_DEFAULT = 16.0
COORD_DECIMALS = 2

BOARD_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
# Box kinds are drawn inside the box x1,y1..x2,y2; line kinds from (x1, y1) to (x2, y2).
BOX_KINDS = frozenset({"rect", "roundrect", "ellipse", "diamond", "cylinder", "cloud"})
LINE_KINDS = frozenset({"line", "arrow"})
SHAPE_KINDS = BOX_KINDS | LINE_KINDS
GEOMETRY = ("x1", "y1", "x2", "y2")
# A line end attached to a box shape (docs/design/17-attached-lines.md): {op_id, fx?, fy?}, where
# fx, fy (0–1, both or neither) pin it to a point of the box; without them it floats on the outline.
ENDS = ("start", "end")
ANCHOR_DECIMALS = 3

# Error codes (docs/design/02-protocol.md).
INVALID_PAYLOAD = "invalid_payload"
TOO_LARGE = "too_large"
NOT_JOINED = "not_joined"
UNKNOWN_OBJECT = "unknown_object"
NOT_OWNER = "not_owner"
STROKE_CLOSED = "stroke_closed"
OBJECT_OPEN = "object_open"
NOT_RESTORABLE = "not_restorable"
BOARD_FULL = "board_full"
RATE_LIMITED = "rate_limited"
PROTOCOL_VERSION_MISMATCH = "protocol_version"
SERVER_ERROR = "server_error"


class ProtocolError(Exception):
    """A payload failed validation. ``code`` is one of the error codes above."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


Point = tuple[float, float]


@dataclass(frozen=True)
class Join:
    v: int
    board_id: str
    name: str


@dataclass(frozen=True)
class StrokeStart:
    color: str
    width: float
    points: tuple[Point, ...]


@dataclass(frozen=True)
class StrokeAppend:
    op_id: int
    points: tuple[Point, ...]


@dataclass(frozen=True)
class StrokeEnd:
    op_id: int


@dataclass(frozen=True)
class Shape:
    kind: str
    x1: float
    y1: float
    x2: float
    y2: float
    color: str
    width: float
    fill: str | None
    label: str = ""
    label_size: float = LABEL_SIZE_DEFAULT
    start: dict[str, Any] | None = field(default=None, hash=False)
    end: dict[str, Any] | None = field(default=None, hash=False)


@dataclass(frozen=True)
class Text:
    x: float
    y: float
    text: str
    size: float
    color: str


@dataclass(frozen=True)
class Mqtt:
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


@dataclass(frozen=True)
class Erase:
    op_ids: tuple[int, ...]


@dataclass(frozen=True)
class Restore:
    """Bring erased objects back from the board's trash (docs/design/16-undo-redo.md)."""

    op_ids: tuple[int, ...]


@dataclass(frozen=True)
class Clear:
    pass


@dataclass(frozen=True)
class Cursor:
    x: float
    y: float


@dataclass(frozen=True)
class Update:
    """Move by (dx, dy) and/or replace properties. ``props`` holds only the properties sent."""

    op_ids: tuple[int, ...]
    dx: float = 0.0
    dy: float = 0.0
    props: dict[str, Any] = field(default_factory=dict, hash=False)


MQTT_TEXT_FIELDS = ("topic", "sender", "receiver", "rate", "payload", "notes")
UPDATE_PROPS = frozenset(
    {"color", "width", "fill", "size", "text", "label", "label_size", "kind", *GEOMETRY, *ENDS}
    | {"qos", "retain", "w", *MQTT_TEXT_FIELDS}
)
# Properties that hold one object's whole text (or its exact geometry): an update with any of
# them may only target one object.
SINGLE_TARGET_PROPS = frozenset({"text", "label", *GEOMETRY, *ENDS, *MQTT_TEXT_FIELDS})


@dataclass(frozen=True)
class Settings:
    """Replace board settings. ``props`` holds only the settings sent."""

    props: dict[str, str] = field(default_factory=dict, hash=False)


Op = (
    StrokeStart
    | StrokeAppend
    | StrokeEnd
    | Shape
    | Text
    | Mqtt
    | Erase
    | Restore
    | Clear
    | Update
    | Settings
)


# ---------------------------------------------------------------- parsers


def parse_join(data: object) -> Join:
    d = _fields(data, required={"v", "board_id"}, optional={"name"})
    v = d["v"]
    if type(v) is not int:
        raise ProtocolError(INVALID_PAYLOAD, "v must be an integer")
    if v != PROTOCOL_VERSION:
        raise ProtocolError(
            PROTOCOL_VERSION_MISMATCH,
            f"protocol version {v} is not supported (server speaks {PROTOCOL_VERSION})",
        )
    board_id = parse_board_id(d["board_id"])
    name = d.get("name", "")
    if not isinstance(name, str):
        raise ProtocolError(INVALID_PAYLOAD, "name must be a string")
    name = name.strip()
    if len(name) > MAX_NAME_LEN:
        raise ProtocolError(TOO_LARGE, f"name is longer than {MAX_NAME_LEN} characters")
    return Join(v=v, board_id=board_id, name=name)


def parse_board_id(value: object) -> str:
    if not isinstance(value, str) or not BOARD_ID_RE.match(value):
        raise ProtocolError(INVALID_PAYLOAD, "board_id must match ^[a-z0-9][a-z0-9-]{0,63}$")
    return value


def is_valid_board_id(value: str) -> bool:
    return bool(BOARD_ID_RE.match(value))


def parse_stroke(data: object) -> Op:
    d = _require_mapping(data)
    phase = d.get("phase")
    if phase == "start":
        d = _fields(d, required={"phase", "color", "width", "points"})
        return StrokeStart(
            color=_color(d["color"], "color"),
            width=_number(d["width"], "width", WIDTH_MIN, WIDTH_MAX),
            points=_points(d["points"]),
        )
    if phase == "append":
        d = _fields(d, required={"phase", "op_id", "points"})
        return StrokeAppend(op_id=_op_id(d["op_id"]), points=_points(d["points"]))
    if phase == "end":
        d = _fields(d, required={"phase", "op_id"})
        return StrokeEnd(op_id=_op_id(d["op_id"]))
    raise ProtocolError(INVALID_PAYLOAD, "phase must be 'start', 'append' or 'end'")


def parse_shape(data: object) -> Shape:
    d = _fields(
        data,
        required={"kind", "x1", "y1", "x2", "y2", "color", "width"},
        optional={"fill", "label", "label_size", *ENDS},
    )
    fill = d.get("fill")
    kind = _kind(d["kind"])
    ends = {k: parse_anchor(d[k], k) for k in ENDS if k in d}
    if any(ends.values()) and kind not in LINE_KINDS:
        raise ProtocolError(INVALID_PAYLOAD, "only lines and arrows can be attached")
    return Shape(
        kind=kind,
        x1=_coord(d["x1"], "x1"),
        y1=_coord(d["y1"], "y1"),
        x2=_coord(d["x2"], "x2"),
        y2=_coord(d["y2"], "y2"),
        color=_color(d["color"], "color"),
        width=_number(d["width"], "width", WIDTH_MIN, WIDTH_MAX),
        fill=None if fill is None else _color(fill, "fill"),
        label=_label(d.get("label", "")),
        label_size=_number(
            d.get("label_size", LABEL_SIZE_DEFAULT), "label_size", TEXT_SIZE_MIN, TEXT_SIZE_MAX
        ),
        start=ends.get("start"),
        end=ends.get("end"),
    )


def parse_anchor(value: object, name: str) -> dict[str, Any] | None:
    """A line end's attachment: null, or {op_id, fx?, fy?}."""
    if value is None:
        return None
    d = _fields(value, required={"op_id"}, optional={"fx", "fy"})
    anchor: dict[str, Any] = {"op_id": _op_id(d["op_id"])}
    if ("fx" in d) != ("fy" in d):
        raise ProtocolError(INVALID_PAYLOAD, f"{name} needs both fx and fy, or neither")
    for k in ("fx", "fy"):
        if k in d:
            anchor[k] = round(_number(d[k], f"{name}.{k}", 0.0, 1.0), ANCHOR_DECIMALS)
    return anchor


def parse_text(data: object) -> Text:
    d = _fields(data, required={"x", "y", "text", "size", "color"})
    return Text(
        x=_coord(d["x"], "x"),
        y=_coord(d["y"], "y"),
        text=_text(d["text"]),
        size=_number(d["size"], "size", TEXT_SIZE_MIN, TEXT_SIZE_MAX),
        color=_color(d["color"], "color"),
    )


def parse_mqtt(data: object) -> Mqtt:
    d = _fields(
        data,
        required={"x", "y", "topic", "sender", "receiver", "color"},
        optional={"w", "qos", "retain", "rate", "payload", "notes"},
    )
    return Mqtt(
        x=_coord(d["x"], "x"),
        y=_coord(d["y"], "y"),
        w=_number(d.get("w", MQTT_W_DEFAULT), "w", MQTT_W_MIN, MQTT_W_MAX),
        topic=parse_topic(d["topic"]),
        qos=_qos(d.get("qos", 0)),
        retain=_bool(d.get("retain", False), "retain"),
        sender=_line(d["sender"], "sender", MQTT_DEVICE_MAX, required=True),
        receiver=_line(d["receiver"], "receiver", MQTT_DEVICE_MAX, required=True),
        rate=_line(d.get("rate", ""), "rate", MQTT_RATE_MAX),
        payload=_multiline(d.get("payload", ""), "payload", MQTT_PAYLOAD_MAX),
        notes=_multiline(d.get("notes", ""), "notes", MQTT_NOTES_MAX),
        color=_color(d["color"], "color"),
    )


def parse_topic(value: object) -> str:
    """An MQTT topic or subscription pattern, checked the way a broker would."""
    if not isinstance(value, str):
        raise ProtocolError(INVALID_PAYLOAD, "topic must be a string")
    if not value:
        raise ProtocolError(INVALID_PAYLOAD, "topic must not be empty")
    if len(value) > MQTT_TOPIC_MAX:
        raise ProtocolError(TOO_LARGE, f"topic is longer than {MQTT_TOPIC_MAX} characters")
    if _has_control(value, allowed=""):
        raise ProtocolError(INVALID_PAYLOAD, "topic must not contain control characters")
    if value != value.strip():
        raise ProtocolError(INVALID_PAYLOAD, "topic must not start or end with whitespace")
    levels = value.split("/")
    for i, level in enumerate(levels, start=1):
        if "+" in level and level != "+":
            raise ProtocolError(INVALID_PAYLOAD, f"'+' must fill a whole topic level (level {i})")
        if "#" in level and (level != "#" or i != len(levels)):
            raise ProtocolError(
                INVALID_PAYLOAD, f"'#' must fill the whole last topic level (level {i})"
            )
    return value


def parse_settings(data: object) -> Settings:
    """Board settings: one-line strings, trimmed; an empty string unsets the setting."""
    d = _fields(data, required=set(), optional=SETTINGS_MAX_LEN.keys())
    if not d:
        raise ProtocolError(INVALID_PAYLOAD, "settings needs at least one setting")
    return Settings({k: _line(v, k, SETTINGS_MAX_LEN[k]) for k, v in d.items()})


def parse_erase(data: object) -> Erase:
    d = _fields(data, required={"op_ids"})
    return Erase(op_ids=_op_ids(d["op_ids"], MAX_ERASE_IDS))


def parse_restore(data: object) -> Restore:
    d = _fields(data, required={"op_ids"})
    return Restore(op_ids=_op_ids(d["op_ids"], MAX_RESTORE_IDS))


def parse_update(data: object) -> Update:
    d = _fields(data, required={"op_ids"}, optional={"dx", "dy", *UPDATE_PROPS})
    if len(d) == 1:
        raise ProtocolError(INVALID_PAYLOAD, "update needs at least one property to change")
    op_ids = _op_ids(d["op_ids"], MAX_UPDATE_IDS)
    span = 2 * COORD_MAX
    dx = round(_number(d.get("dx", 0), "dx", -span, span), COORD_DECIMALS)
    dy = round(_number(d.get("dy", 0), "dy", -span, span), COORD_DECIMALS)
    props: dict[str, Any] = {}
    if "color" in d:
        props["color"] = _color(d["color"], "color")
    if "width" in d:
        props["width"] = _number(d["width"], "width", WIDTH_MIN, WIDTH_MAX)
    if "fill" in d:
        props["fill"] = None if d["fill"] is None else _color(d["fill"], "fill")
    if "size" in d:
        props["size"] = _number(d["size"], "size", TEXT_SIZE_MIN, TEXT_SIZE_MAX)
    if "text" in d:
        props["text"] = _text(d["text"])
    if "label" in d:
        props["label"] = _label(d["label"])
    if "label_size" in d:
        props["label_size"] = _number(d["label_size"], "label_size", TEXT_SIZE_MIN, TEXT_SIZE_MAX)
    if "kind" in d:
        props["kind"] = _kind(d["kind"])
    for name in ENDS:
        if name in d:
            props[name] = parse_anchor(d[name], name)
    if "w" in d:
        props["w"] = _number(d["w"], "w", MQTT_W_MIN, MQTT_W_MAX)
    if "qos" in d:
        props["qos"] = _qos(d["qos"])
    if "retain" in d:
        props["retain"] = _bool(d["retain"], "retain")
    if "topic" in d:
        props["topic"] = parse_topic(d["topic"])
    for name in ("sender", "receiver"):
        if name in d:
            props[name] = _line(d[name], name, MQTT_DEVICE_MAX, required=True)
    if "rate" in d:
        props["rate"] = _line(d["rate"], "rate", MQTT_RATE_MAX)
    if "payload" in d:
        props["payload"] = _multiline(d["payload"], "payload", MQTT_PAYLOAD_MAX)
    if "notes" in d:
        props["notes"] = _multiline(d["notes"], "notes", MQTT_NOTES_MAX)
    geometry = [k for k in GEOMETRY if k in d]
    if geometry:
        if len(geometry) != len(GEOMETRY):
            raise ProtocolError(INVALID_PAYLOAD, "x1, y1, x2 and y2 must be changed together")
        if "dx" in d or "dy" in d:
            raise ProtocolError(INVALID_PAYLOAD, "send either a move (dx, dy) or new geometry")
        props.update({k: _coord(d[k], k) for k in GEOMETRY})
    single = sorted(SINGLE_TARGET_PROPS & props.keys())
    if single and len(op_ids) != 1:
        raise ProtocolError(
            INVALID_PAYLOAD, f"{', '.join(single)} can only be changed on one object at a time"
        )
    return Update(op_ids=op_ids, dx=dx, dy=dy, props=props)


def parse_cursor(data: object) -> Cursor:
    d = _fields(data, required={"x", "y"})
    return Cursor(x=_coord(d["x"], "x"), y=_coord(d["y"], "y"))


def parse_clear(data: object) -> Clear:
    _fields(data, required=set())
    return Clear()


# ---------------------------------------------------------------- helpers


def _require_mapping(data: object) -> Mapping[str, Any]:
    if not isinstance(data, Mapping):
        raise ProtocolError(INVALID_PAYLOAD, "payload must be an object")
    return data


def _fields(
    data: object, *, required: set[str], optional: frozenset[str] | set[str] = frozenset()
) -> Mapping[str, Any]:
    d = _require_mapping(data)
    missing = required - d.keys()
    if missing:
        raise ProtocolError(INVALID_PAYLOAD, f"missing field(s): {', '.join(sorted(missing))}")
    unknown = d.keys() - required - optional
    if unknown:
        raise ProtocolError(INVALID_PAYLOAD, f"unknown field(s): {', '.join(sorted(unknown))}")
    return d


def _number(value: object, name: str, lo: float, hi: float) -> float:
    # bool is a subclass of int; reject it explicitly.
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must be a number")
    number = float(value)
    if not math.isfinite(number):
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must be finite")
    if not lo <= number <= hi:
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must be between {lo:g} and {hi:g}")
    return number


def _coord(value: object, name: str) -> float:
    return round(_number(value, name, -COORD_MAX, COORD_MAX), COORD_DECIMALS)


def _op_id(value: object) -> int:
    if type(value) is not int or value < 1:
        raise ProtocolError(INVALID_PAYLOAD, "op_id must be a positive integer")
    return value


def _op_ids(value: object, max_ids: int) -> tuple[int, ...]:
    if not isinstance(value, Sequence) or isinstance(value, str):
        raise ProtocolError(INVALID_PAYLOAD, "op_ids must be an array")
    if not value:
        raise ProtocolError(INVALID_PAYLOAD, "op_ids must not be empty")
    if len(value) > max_ids:
        raise ProtocolError(TOO_LARGE, f"at most {max_ids} op_ids")
    # Keep the first occurrence of each id, in order.
    return tuple(dict.fromkeys(_op_id(v) for v in value))


def _text(value: object) -> str:
    if not isinstance(value, str):
        raise ProtocolError(INVALID_PAYLOAD, "text must be a string")
    if len(value) > MAX_TEXT_LEN:
        raise ProtocolError(TOO_LARGE, f"text is longer than {MAX_TEXT_LEN} characters")
    if not value.strip():
        raise ProtocolError(INVALID_PAYLOAD, "text must not be empty")
    if any(ord(c) < 32 and c not in "\n\t" for c in value):
        raise ProtocolError(INVALID_PAYLOAD, "text must not contain control characters")
    return value


def _label(value: object) -> str:
    """A shape label: may be empty (no label); whitespace-only counts as empty."""
    if not isinstance(value, str):
        raise ProtocolError(INVALID_PAYLOAD, "label must be a string")
    if len(value) > MAX_LABEL_LEN:
        raise ProtocolError(TOO_LARGE, f"label is longer than {MAX_LABEL_LEN} characters")
    if any(ord(c) < 32 and c not in "\n\t" for c in value):
        raise ProtocolError(INVALID_PAYLOAD, "label must not contain control characters")
    return value if value.strip() else ""


def _has_control(value: str, allowed: str) -> bool:
    return any((ord(c) < 32 or c == "\x7f") and c not in allowed for c in value)


def _line(value: object, name: str, max_len: int, *, required: bool = False) -> str:
    """One line of text, trimmed. ``required`` rejects an empty (or blank) value."""
    if not isinstance(value, str):
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must be a string")
    value = value.strip()
    if len(value) > max_len:
        raise ProtocolError(TOO_LARGE, f"{name} is longer than {max_len} characters")
    if required and not value:
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must not be empty")
    if _has_control(value, allowed=""):
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must be one line without control characters")
    return value


def _multiline(value: object, name: str, max_len: int) -> str:
    """Free text: newlines and tabs allowed, may be empty, stored as typed."""
    if not isinstance(value, str):
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must be a string")
    if len(value) > max_len:
        raise ProtocolError(TOO_LARGE, f"{name} is longer than {max_len} characters")
    if _has_control(value, allowed="\n\t"):
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must not contain control characters")
    return value


def _qos(value: object) -> int:
    if type(value) is not int or value not in (0, 1, 2):
        raise ProtocolError(INVALID_PAYLOAD, "qos must be 0, 1 or 2")
    return value


def _bool(value: object, name: str) -> bool:
    if not isinstance(value, bool):
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must be true or false")
    return value


def _kind(value: object) -> str:
    # Check the type first: a list or dict isn't hashable, so `in` would raise TypeError.
    if not isinstance(value, str) or value not in SHAPE_KINDS:
        raise ProtocolError(INVALID_PAYLOAD, f"kind must be one of {sorted(SHAPE_KINDS)}")
    return value


def _color(value: object, name: str) -> str:
    if not isinstance(value, str) or not COLOR_RE.match(value):
        raise ProtocolError(INVALID_PAYLOAD, f"{name} must be a #rrggbb color")
    return value.lower()


def _points(value: object, max_points: int = MAX_POINTS_PER_BATCH) -> tuple[Point, ...]:
    if not isinstance(value, Sequence) or isinstance(value, str):
        raise ProtocolError(INVALID_PAYLOAD, "points must be an array")
    if not value:
        raise ProtocolError(INVALID_PAYLOAD, "points must not be empty")
    if len(value) > max_points:
        raise ProtocolError(TOO_LARGE, f"at most {max_points} points per batch")
    points = []
    for point in value:
        if not isinstance(point, Sequence) or isinstance(point, str) or len(point) != 2:
            raise ProtocolError(INVALID_PAYLOAD, "each point must be [x, y]")
        points.append((_coord(point[0], "x"), _coord(point[1], "y")))
    return tuple(points)
