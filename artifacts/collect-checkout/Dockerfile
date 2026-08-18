# PulsePay Collect — payer checkout image.
#
# Multi-stage: build the SPA with Node, serve the static output with Caddy. Build context is the
# REPOSITORY ROOT (pnpm workspace); set the Railway service's Dockerfile path to
# `artifacts/collect-checkout/Dockerfile` and leave the root directory unset.

# ---------------------------------------------------------------------------- build
# GLIBC, not alpine: `pnpm-lock.yaml` pins glibc-specific optional native binaries for the bundler,
# so an alpine (musl) build fails to resolve them. Verified by a failing build, not assumed.
FROM node:22-bookworm-slim AS build

RUN corepack enable
WORKDIR /repo

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY tsconfig.base.json ./
COPY artifacts/collect-ui ./artifacts/collect-ui
COPY artifacts/collect-checkout ./artifacts/collect-checkout

# Strip state inherited from the build host: a stale `dist/`, and a `node_modules/` whose pnpm
# symlinks point at host paths. Without this the image can ship a previously-built asset alongside
# the fresh one.
RUN rm -rf artifacts/collect-ui/node_modules \
           artifacts/collect-checkout/node_modules \
           artifacts/collect-checkout/dist

RUN pnpm install --frozen-lockfile --ignore-scripts \
    --filter @workspace/collect-checkout...

# The API origin is compiled into the bundle, so it is a BUILD input. The app's own vite config
# refuses to build without it; this check fails earlier with a clearer message.
ARG COLLECT_API_BASE_URL
RUN test -n "$COLLECT_API_BASE_URL" || (echo "COLLECT_API_BASE_URL build arg is required" && exit 1)
RUN COLLECT_API_BASE_URL="$COLLECT_API_BASE_URL" \
    pnpm --filter @workspace/collect-checkout run build

# ---------------------------------------------------------------------------- serve
FROM caddy:2-alpine

COPY artifacts/collect-checkout/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/artifacts/collect-checkout/dist /srv/dist
