# syntax=docker/dockerfile:1
# Optional container for running and testing the whiteboard (see docs/adr/0009).
# Multi-arch base image: builds natively on the Pi (linux/arm64) and on x86 dev boxes.
# Match PYTHON_VERSION to the Pi's `python3 --version` when possible.
ARG PYTHON_VERSION=3.13

# ---------------------------------------------------------------- base (runtime)
FROM python:${PYTHON_VERSION}-slim AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN useradd --system --create-home --uid 1000 whiteboard \
    && mkdir -p /data \
    && chown whiteboard:whiteboard /data

WORKDIR /app

# Dependencies first for layer caching. Only ARM64-wheel / pure-Python deps allowed;
# do not add build-essential or other compilers here.
COPY requirements.txt ./
RUN pip install -r requirements.txt

COPY pyproject.toml ./
COPY src ./src
RUN pip install --no-deps .

ENV WHITEBOARD_DB=/data/whiteboard.db \
    WHITEBOARD_HOST=0.0.0.0 \
    WHITEBOARD_PORT=5000

VOLUME ["/data"]
EXPOSE 5000
USER whiteboard

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/healthz' % os.environ.get('WHITEBOARD_PORT', '5000'), timeout=2)"]

# Exec form: python is PID 1 and receives SIGTERM directly, so the final
# SQLite flush runs on `docker stop` (docs/adr/0004). Single process (docs/adr/0002).
STOPSIGNAL SIGTERM
CMD ["python", "-m", "whiteboard"]

# ---------------------------------------------------------------- test
FROM base AS test

USER root
COPY requirements-dev.txt ./
RUN pip install -r requirements-dev.txt
COPY tests ./tests
RUN chown -R whiteboard:whiteboard /app
USER whiteboard

# Tests run against the installed (non-editable) package, which also catches
# missing package data (static/, templates/).
ENV RUFF_CACHE_DIR=/tmp/ruff-cache \
    PYTEST_ADDOPTS="-p no:cacheprovider"
HEALTHCHECK NONE
CMD ["sh", "-c", "ruff check . && ruff format --check . && pytest"]
