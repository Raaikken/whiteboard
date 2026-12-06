from __future__ import annotations

from pathlib import Path

import pytest

from whiteboard import create_app, get_config, shutdown
from whiteboard.config import DEFAULT_PORT, Config, ConfigError


def test_defaults():
    config = Config.from_env({})
    assert config.db_path == Path("whiteboard.db")
    assert config.host == "0.0.0.0"
    assert config.port == DEFAULT_PORT
    assert config.log_level == "INFO"


def test_reads_env():
    config = Config.from_env(
        {
            "WHITEBOARD_DB": "/data/wb.db",
            "WHITEBOARD_HOST": "127.0.0.1",
            "WHITEBOARD_PORT": "8080",
            "SECRET_KEY": "s3cret",
            "WHITEBOARD_LOG_LEVEL": "debug",
        }
    )
    assert config == Config(
        db_path=Path("/data/wb.db"),
        host="127.0.0.1",
        port=8080,
        secret_key="s3cret",
        log_level="DEBUG",
    )


def test_missing_secret_key_is_random_and_warns(caplog):
    first = Config.from_env({})
    second = Config.from_env({})
    assert len(first.secret_key) == 64
    assert first.secret_key != second.secret_key
    assert "SECRET_KEY is not set" in caplog.text


def test_empty_values_fall_back_to_defaults():
    # compose.yaml passes SECRET_KEY="" when .env doesn't set it.
    config = Config.from_env({"WHITEBOARD_PORT": "", "SECRET_KEY": ""})
    assert config.port == DEFAULT_PORT
    assert config.secret_key


@pytest.mark.parametrize("port", ["abc", "0", "65536", "-1", "5000.5"])
def test_invalid_port(port):
    with pytest.raises(ConfigError, match="WHITEBOARD_PORT"):
        Config.from_env({"WHITEBOARD_PORT": port})


def test_invalid_log_level():
    with pytest.raises(ConfigError, match="WHITEBOARD_LOG_LEVEL"):
        Config.from_env({"WHITEBOARD_LOG_LEVEL": "loud"})


def test_create_app_uses_given_config(config):
    app = create_app(config)
    assert get_config(app) is config
    assert app.config["SECRET_KEY"] == "test"
    shutdown(app)


def test_create_app_reads_process_env(monkeypatch, tmp_path):
    monkeypatch.setenv("WHITEBOARD_DB", str(tmp_path / "env.db"))
    monkeypatch.setenv("WHITEBOARD_PORT", "5123")
    monkeypatch.setenv("SECRET_KEY", "from-env")
    app = create_app()
    config = get_config(app)
    assert config.db_path == tmp_path / "env.db"
    assert config.port == 5123
    shutdown(app)
