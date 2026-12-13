# syntax=docker/dockerfile:1.7
# TideHand Self-Hosted Zero-Knowledge Relay (M03 / P1-5)
# Multi-stage, multi-architecture production image (`linux/amd64`, `linux/arm64`).
# Bundles `@tidehand/remote-relay` and `@tidehand/remote-protocol` into a single
# pure-ESM artifact (`dist/relay.mjs`) with only pure-JS `ws` at runtime.

FROM --platform=$BUILDPLATFORM node:24-alpine AS builder
WORKDIR /build

ARG ESBUILD_VERSION=0.28.2
ARG WS_VERSION=8.23.0

COPY packages/avatar-kit/package.json packages/avatar-kit/
COPY packages/avatar-kit/src packages/avatar-kit/src
COPY packages/i18n/package.json packages/i18n/
COPY packages/i18n/src packages/i18n/src
COPY packages/remote-protocol/package.json packages/remote-protocol/
COPY packages/remote-protocol/src packages/remote-protocol/src
COPY packages/remote-relay/package.json packages/remote-relay/
COPY packages/remote-relay/src packages/remote-relay/src

# Bundle platform-independent ESM natively on BUILDPLATFORM (zero QEMU overhead).
RUN npm install --no-save --no-audit --no-fund "esbuild@${ESBUILD_VERSION}" && \
    npx esbuild packages/remote-relay/src/cli.ts \
      --bundle \
      --platform=node \
      --format=esm \
      --target=node22 \
      --external:ws \
      --alias:@tidehand/avatar-kit=./packages/avatar-kit/src/index.ts \
      --alias:@tidehand/i18n=./packages/i18n/src/index.ts \
      --alias:@tidehand/i18n/schedule=./packages/i18n/src/schedule-format.ts \
      --alias:@tidehand/remote-protocol=./packages/remote-protocol/src/index.ts \
      --alias:@tidehand/remote-protocol/node=./packages/remote-protocol/src/crypto/node.ts \
      --outfile=/build/dist/relay.mjs

# Prepare pure-JS runtime dependency (`ws`) once on BUILDPLATFORM.
WORKDIR /runtime-deps
RUN npm init -y >/dev/null 2>&1 && \
    npm pkg set type=module && \
    npm install --omit=dev --ignore-scripts --no-audit --no-fund "ws@${WS_VERSION}" && \
    rm -rf /root/.npm

FROM node:24-alpine AS runtime
WORKDIR /app

# Keep application files root-owned (immutable to the runtime user) and pre-create
# `/data` owned by UID/GID 1000 (`node`) before VOLUME so fresh volumes are writable.
COPY --from=builder --chown=root:root /runtime-deps/package.json /app/package.json
COPY --from=builder --chown=root:root /runtime-deps/node_modules /app/node_modules
COPY --from=builder --chown=root:root /build/dist/relay.mjs /app/dist/relay.mjs
COPY --chown=root:root LICENSE /app/LICENSE
COPY --chown=root:root NOTICE /app/NOTICE
RUN mkdir -p /data && \
    chown 1000:1000 /data && \
    chmod 700 /data

ENV NODE_ENV=production \
    TIDEHAND_RELAY_HOST=0.0.0.0 \
    TIDEHAND_RELAY_PORT=8443 \
    TIDEHAND_RELAY_DATA_DIR=/data

USER node
VOLUME ["/data"]
EXPOSE 8443

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD sh -c 'scheme=http; cfg="${TIDEHAND_RELAY_DATA_DIR:-/data}/config.json"; if [ -n "${TIDEHAND_RELAY_TLS_CERT:-}" ]; then scheme=https; elif [ "${TIDEHAND_RELAY_AUTO_TLS:-}" = "1" ] || [ "${TIDEHAND_RELAY_AUTO_TLS:-}" = "true" ]; then scheme=https; elif [ "${TIDEHAND_RELAY_AUTO_TLS:-}" != "0" ] && [ "${TIDEHAND_RELAY_AUTO_TLS:-}" != "false" ] && [ -f "$cfg" ] && grep -Eq "\"autoTls\"[[:space:]]*:[[:space:]]*true" "$cfg"; then scheme=https; fi; wget --no-check-certificate -qO- "${scheme}://127.0.0.1:${TIDEHAND_RELAY_PORT:-8443}/v1/health" >/dev/null || exit 1'

ENTRYPOINT ["node", "/app/dist/relay.mjs"]
CMD []
