# syntax=docker/dockerfile:1
#
# Space station. Node runs the TypeScript server directly (type stripping), and serves the web app that the first stage
# builds. The image also carries the docker CLI with buildx (GitHub builds) and git (fetching one commit); Compose is
# not needed. Build it on the server itself, so the CPU architecture matches:
#
#   docker compose -f deploy/docker-compose.yml up -d --build
#
# or run the one .github/workflows/publish-image.yml publishes for x86-64 and arm64 on every push to main.

ARG NODE_IMAGE=node:26-slim
ARG DOCKER_CLI_IMAGE=docker:29-cli
ARG BUILDX_IMAGE=docker/buildx-bin:0.39.1

FROM ${DOCKER_CLI_IMAGE} AS docker-cli
FROM ${BUILDX_IMAGE} AS buildx

# ── web app ──────────────────────────────────────────────────────────────────────────────────────────────────────────
# Runs on the building machine's own CPU even when the image is for another: its output is plain files, and a Vite
# build under emulation takes many times longer.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS web
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
# install scripts stay off (dockerode's optional native modules are not needed)
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN npm run build -w @space-station/web

# ── server dependencies (production only, server + shared workspaces) ───────────────────────────────────────────────
FROM ${NODE_IMAGE} AS server-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund --workspace @space-station/server \
 # TypeScript arrives as tRPC's (type-only) peer dependency; Node strips types itself and nothing imports it
 && rm -rf node_modules/typescript node_modules/@typescript

# ── runtime ──────────────────────────────────────────────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE}
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=buildx /buildx /usr/local/lib/docker/cli-plugins/docker-buildx

WORKDIR /app
COPY --from=server-deps /app/node_modules node_modules
COPY package.json ./
COPY packages/shared packages/shared
COPY apps/server/package.json apps/server/
COPY apps/server/src apps/server/src
COPY --from=web /src/apps/web/dist apps/web/dist

ENV NODE_ENV=production \
    SPACE_STATION_DATA_DIR=/data \
    SPACE_STATION_HOST=0.0.0.0 \
    SPACE_STATION_PORT=3000 \
    SPACE_STATION_WEB_DIST=/app/apps/web/dist
EXPOSE 3000

# The process needs the Docker socket, which is root-equivalent on the host whatever user runs it here.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "apps/server/src/main.ts"]
