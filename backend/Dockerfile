FROM python:3.15-alpine AS base

ENV PYTHONUNBUFFERED=1 \
    PIP_ROOT_USER_ACTION=ignore

FROM base AS builder

WORKDIR /build

COPY pyproject.toml .
RUN --mount=type=cache,target=/root/.cache/pip \
    pip wheel --only-deps --wheel-dir=/wheels .

COPY src src
RUN --mount=type=cache,target=/root/.cache/pip \
    pip wheel --no-deps --wheel-dir=/wheels .

FROM base

ENV PIP_NO_CACHE_DIR=1

WORKDIR /app

RUN apk add --no-cache ffmpeg

RUN --mount=type=bind,from=builder,source=/wheels,target=/wheels \
    pip install --no-index --find-links=/wheels ise_record && \
    pip uninstall -y pip

COPY src/run_server.sh .

# To be able to run as non-root by default. Normally we expect a bind mount at /app/data, in which
# case the mounted directory's permissions will be used.
RUN mkdir data && \
    chown 1000:1000 data && \
    ln -s /usr/local/bin/ise-rerender rerender.py

# Run as non-root by default. We expect this to be overridden in deployment.
USER 1000:1000
ENTRYPOINT [ "/app/run_server.sh" ]

HEALTHCHECK \
    --interval=5m \
    --timeout=5s \
    --start-period=30s \
    --start-interval=5s \
    CMD wget --spider --tries=1 "http://127.0.0.1:${PORT:-8000}${ISE_RECORD_ROUTE_PREFIX}/api/health"
