"""Configuration from environment variables (docs/design/10-deployment-pi.md).

This is the only module that reads the environment.
"""

from __future__ import annotations

import logging
import secrets
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger(__name__)

DEFAULT_DB = "whiteboard.db"
DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 5000
DEFAULT_LOG_LEVEL = "INFO"
LOG_LEVELS = frozenset({"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"})


class ConfigError(ValueError):
    """Raised when an environment variable has an invalid value."""


@dataclass(frozen=True)
class Config:
    db_path: Path
    host: str
    port: int
    secret_key: str
    log_level: str

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> Config:
        return cls(
            db_path=Path(env.get("WHITEBOARD_DB") or DEFAULT_DB),
            host=env.get("WHITEBOARD_HOST") or DEFAULT_HOST,
            port=_parse_port(env.get("WHITEBOARD_PORT")),
            secret_key=_secret_key(env.get("SECRET_KEY")),
            log_level=_parse_log_level(env.get("WHITEBOARD_LOG_LEVEL")),
        )


def _parse_port(raw: str | None) -> int:
    if not raw:
        return DEFAULT_PORT
    try:
        port = int(raw)
    except ValueError:
        raise ConfigError(f"WHITEBOARD_PORT must be an integer, got {raw!r}") from None
    if not 1 <= port <= 65535:
        raise ConfigError(f"WHITEBOARD_PORT must be in 1-65535, got {port}")
    return port


def _secret_key(raw: str | None) -> str:
    if raw:
        return raw
    log.warning("SECRET_KEY is not set; using a random key for this run")
    return secrets.token_hex(32)


def _parse_log_level(raw: str | None) -> str:
    level = (raw or DEFAULT_LOG_LEVEL).upper()
    if level not in LOG_LEVELS:
        raise ConfigError(f"WHITEBOARD_LOG_LEVEL must be one of {sorted(LOG_LEVELS)}, got {raw!r}")
    return level
