FROM python:3.15-alpine AS base

ENV PYTHONUNBUFFERED=1

FROM base AS builder
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/

ENV UV_PYTHON_DOWNLOADS=0 \
    UV_NO_DEV=1 \
    UV_COMPILE_BYTECODE=1

WORKDIR /app

COPY uv.lock .
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-install-project --no-editable

COPY pyproject.toml .
COPY src src
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-editable

FROM base

RUN python -m compileall -q /usr/local/lib
RUN apk add --no-cache ffmpeg

WORKDIR /app

COPY --from=builder /app/.venv .venv

# To be able to run as non-root by default. Normally we expect a bind mount at /app/data, in which
# case the mounted directory's permissions will be used.
RUN mkdir data && \
    chown 1000:1000 data && \
    ln -s /app/.venv/bin/ise-rerender rerender.py

# Run as non-root by default. We expect this to be overridden in deployment.
USER 1000:1000

ENV PATH="/app/.venv/bin:$PATH" \
    UVICORN_HOST="0.0.0.0" \
    UVICORN_PORT="8000"

ENTRYPOINT [ "uvicorn", "ise_record.server:app" ]

HEALTHCHECK \
    --interval=5m \
    --timeout=5s \
    --start-period=30s \
    --start-interval=5s \
    CMD wget --spider --tries=1 "http://127.0.0.1:${UVICORN_PORT}${ISE_RECORD_ROUTE_PREFIX}/api/health"
