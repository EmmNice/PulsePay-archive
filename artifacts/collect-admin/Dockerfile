# PulsePay Collect — platform admin console image.
#
# Multi-stage: build the SPA with Node, serve the static output with Caddy. Build context is the
# REPOSITORY ROOT (pnpm workspace); set the Railway service's Dockerfile path to
# `artifacts/collect-admin/Dockerfile` and leave the root directory unset.
#
# This image must be deployed to its OWN service on its OWN domain, never alongside a
# customer-facing surface. That is not a preference: an admin console reachable on a customer
# domain is an incident this repository has already had.

# ---------------------------------------------------------------------------- build
# GLIBC, not alpine: the lockfile pins glibc-specific optional native binaries for the bundler.
FROM node:22-bookworm-slim AS build

RUN corepack enable
WORKDIR /repo

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY tsconfig.base.json ./
COPY artifacts/collect-ui ./artifacts/collect-ui
COPY artifacts/collect-admin ./artifacts/collect-admin

# Strip state inherited from the build host, so the image is built from source.
RUN rm -rf artifacts/collect-ui/node_modules \
           artifacts/collect-admin/node_modules \
           artifacts/collect-admin/dist

RUN pnpm install --frozen-lockfile --ignore-scripts \
    --filter @workspace/collect-admin...

ARG COLLECT_API_BASE_URL
RUN test -n "$COLLECT_API_BASE_URL" || (echo "COLLECT_API_BASE_URL build arg is required" && exit 1)
RUN COLLECT_API_BASE_URL="$COLLECT_API_BASE_URL" \
    pnpm --filter @workspace/collect-admin run build

# ---------------------------------------------------------------------------- serve
FROM caddy:2-alpine

COPY artifacts/collect-admin/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/artifacts/collect-admin/dist /srv/dist
