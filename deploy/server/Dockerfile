# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json LICENSE NOTICE ./
COPY packages ./packages
COPY scripts/build-server.mjs ./scripts/build-server.mjs
COPY src ./src

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN pnpm install --frozen-lockfile \
  && pnpm run build:server \
  && pnpm prune --prod

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production \
    TIDEHAND_DATA_DIR=/data \
    TIDEHAND_SERVER_HOST=0.0.0.0 \
    TIDEHAND_SERVER_PORT=49218 \
    TIDEHAND_TRUST_PROXY=1

RUN groupadd --gid 1000 tidehand \
  && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash tidehand \
  && mkdir -p /app /data \
  && chown -R 1000:1000 /app /data \
  && chmod 700 /data

WORKDIR /app
COPY --from=builder --chown=1000:1000 /app/package.json ./package.json
COPY --from=builder --chown=1000:1000 /app/LICENSE ./LICENSE
COPY --from=builder --chown=1000:1000 /app/NOTICE ./NOTICE
COPY --from=builder --chown=1000:1000 /app/node_modules ./node_modules
COPY --from=builder --chown=1000:1000 /app/out/server ./out/server

RUN printf '#!/bin/sh\nexec node /app/out/server/cli.cjs "$@"\n' > /usr/local/bin/tidehand-server \
  && chmod 755 /usr/local/bin/tidehand-server

USER tidehand
VOLUME ["/data"]
EXPOSE 49218

HEALTHCHECK --interval=20s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:49218/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["tidehand-server"]
CMD ["start"]
