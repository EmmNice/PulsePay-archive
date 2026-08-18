# PulsePay Collect — Collection API image.
#
# BUILD CONTEXT IS THE REPOSITORY ROOT (pnpm workspace). Set the Railway service's Dockerfile path
# to `artifacts/collect-api/Dockerfile` and leave the root directory unset.
#
# GLIBC, not alpine, for the same reason as the frontend images: `pnpm-lock.yaml` was generated on
# glibc and pins glibc-specific optional native binaries. Matching the lockfile's libc keeps the
# install reproducible.
#
# ── A KNOWN TRADE-OFF, STATED RATHER THAN HIDDEN ────────────────────────────────────────────────
# `collect-api` has no build script: its start command is `tsx src/main.ts`, and `tsx` is a
# devDependency. So this image installs devDependencies, which also pulls in `@electric-sql/pglite`
# — a WebAssembly Postgres used only by the test suite — and starts a TypeScript entry point at
# runtime.
#
# That works and is what ships today, but it is not what a payments service should run in
# production: a larger image, a slower cold start, and test-only code present in a production
# artifact. The fix is a one-line esbuild bundle (the consumer `api-server` already does exactly
# this, producing `dist/index.mjs`), after which this image installs `--prod` only and starts with
# plain `node`. That is recorded as the single prerequisite repo change in
# `docs/payment-collection/RAILWAY-SETUP.md`, and it is deliberately NOT applied here because it
# changes how the service boots and wants approval alongside the deployment plan.
# ────────────────────────────────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim

RUN corepack enable

WORKDIR /repo

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY tsconfig.base.json ./
COPY artifacts/collect-api ./artifacts/collect-api

# Strip state inherited from a developer's working tree, so the image is built from source rather
# than from whatever the build host happened to contain.
RUN rm -rf artifacts/collect-api/node_modules artifacts/collect-api/dist

# `--ignore-scripts` keeps an unrelated package's postinstall out of this image. `bcryptjs` and
# `pg` are both pure JS, so nothing here needs a native build step.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @workspace/collect-api...

# Railway injects PORT; the app reads it. Never hard-code a port here.
ENV NODE_ENV=production

# Migrations are NOT run at container start. They need the OWNER role while the service itself
# connects as the least-privilege `collect_app` role, so they are a separate, deliberate step —
# see RAILWAY-SETUP.md. Running them on boot would also mean every replica racing the same DDL.
CMD ["pnpm", "--filter", "@workspace/collect-api", "run", "start"]
