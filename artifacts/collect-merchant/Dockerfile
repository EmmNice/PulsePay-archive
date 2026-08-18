# PulsePay Collect — merchant dashboard image.
#
# Multi-stage: build the SPA with Node, serve the static output with Caddy. This is the approach
# Railway recommends for production SPAs, and it is deliberately builder-independent — the image
# does not depend on which auto-detecting builder the platform happens to use.
#
# BUILD CONTEXT IS THE REPOSITORY ROOT, because this is a pnpm workspace: the app depends on
# @workspace/collect-ui as a linked workspace package, so the install needs the workspace manifests.
# Set the Railway service's Dockerfile path to `artifacts/collect-merchant/Dockerfile` and leave the
# root directory unset.

# ---------------------------------------------------------------------------- build
#
# GLIBC (bookworm), NOT alpine — and this was verified by a failing build rather than assumed.
#
# Vite's bundler ships a platform-specific native binary as an optional dependency, and
# `pnpm-lock.yaml` was generated on glibc, so it pins `@rollup/rollup-linux-x64-gnu`. Building on
# alpine asks for the musl variant, which the lockfile does not contain, and the build dies with
# "Cannot find module '@rollup/rollup-linux-x64-musl'". Matching the lockfile's libc is the fix;
# the alternative — regenerating the lockfile on musl — would break every other build in the repo.
FROM node:22-bookworm-slim AS build

# Corepack activates the exact pnpm pinned in package.json's `packageManager` field, so the image
# and a developer's machine resolve dependencies identically.
RUN corepack enable

WORKDIR /repo

# Workspace manifests first, so a dependency-only change reuses the install layer.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY tsconfig.base.json ./

# Only the packages this app actually needs: itself and the design system.
COPY artifacts/collect-ui/package.json ./artifacts/collect-ui/
COPY artifacts/collect-merchant/package.json ./artifacts/collect-merchant/

COPY artifacts/collect-ui ./artifacts/collect-ui
COPY artifacts/collect-merchant ./artifacts/collect-merchant

# Strip anything inherited from a developer's working tree.
#
# `COPY` takes the directory as it is on the build host, which includes a stale `dist/` and a
# `node_modules/` whose pnpm symlinks point at host paths. Verified, not theoretical: the first
# image built this way contained a previously-built asset bundle alongside the fresh one, so the
# image would have shipped — and served — a file no longer referenced by index.html.
#
# Removing both means the image is built from SOURCE rather than from whatever state the machine
# happened to be in. The install below then runs after this, so it recreates the links correctly.
RUN rm -rf artifacts/collect-ui/node_modules \
           artifacts/collect-merchant/node_modules \
           artifacts/collect-merchant/dist

# `--filter ...` (with the trailing ellipsis) installs the app and its workspace dependencies only.
# `--ignore-scripts` keeps a postinstall in an unrelated package from running in this image.
RUN pnpm install --frozen-lockfile --ignore-scripts \
    --filter @workspace/collect-merchant...

# The API origin is a BUILD-time input: it is compiled into the bundle. The build fails without it
# by design, so an image can never be produced pointing at the wrong API.
ARG COLLECT_API_BASE_URL
RUN test -n "$COLLECT_API_BASE_URL" || (echo "COLLECT_API_BASE_URL build arg is required" && exit 1)
RUN COLLECT_API_BASE_URL="$COLLECT_API_BASE_URL" \
    pnpm --filter @workspace/collect-merchant run build

# ---------------------------------------------------------------------------- serve
FROM caddy:2-alpine

COPY artifacts/collect-merchant/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/artifacts/collect-merchant/dist /srv/dist

# No CMD needed: the Caddy image already runs `caddy run --config /etc/caddy/Caddyfile`.
