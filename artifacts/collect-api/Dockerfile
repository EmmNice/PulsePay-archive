# PulsePay Collect — Collection API image.
#
# BUILD CONTEXT IS THE REPOSITORY ROOT (pnpm workspace). Set the Railway service's Dockerfile path
# to `artifacts/collect-api/Dockerfile` and leave the root directory unset.
#
# GLIBC, not alpine, for the same reason as the frontend images: `pnpm-lock.yaml` was generated on
# glibc and pins glibc-specific optional native binaries. Matching the lockfile's libc keeps the
# install reproducible. Regenerating the lockfile on musl instead would change resolution for every
# other package in the repository, including the consumer product.
#
# TWO STAGES, because the build needs TypeScript and production must not have it. The earlier
# single-stage version ran `tsx src/main.ts`, which forced devDependencies into the running image —
# including `@electric-sql/pglite`, a WebAssembly Postgres used only by the test suite. A payments
# service should not carry its test database into production. See `tsconfig.build.json` for why the
# build is `tsc` and emphatically not a bundler.

# ── Stage 1: compile ────────────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS builder

RUN corepack enable

WORKDIR /repo

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY tsconfig.base.json ./
COPY artifacts/collect-api ./artifacts/collect-api

# Strip ALL state inherited from a developer's working tree, so the image is built from source rather
# than from whatever the build host happened to contain. Every item here has already caused a real
# failure:
#
#   · `dist/` — a stale local build was copied in and shipped alongside the freshly built one.
#   · `node_modules/` — a host tree with the wrong libc's native binaries.
#   · `*.tsbuildinfo` — the subtle one. `tsc` is incremental, so with a stale build-info file
#     present but `dist/` deleted, it compared timestamps, concluded there was nothing to do, and
#     EXITED 0 HAVING EMITTED NOTHING. The build "succeeded" and produced no entry point. Deleting
#     `dist/` without also deleting the build-info that describes it is not a clean build.
# `find`, not a shell glob. `*.tsbuildinfo` does not match `.build.tsbuildinfo`, because shell globs
# skip dotfiles — which let the stale build-info survive and reproduced the exact failure this step
# exists to prevent. `find -name` matches dotfiles.
RUN rm -rf artifacts/collect-api/node_modules artifacts/collect-api/dist \
 && find artifacts/collect-api -maxdepth 1 -name '*.tsbuildinfo' -delete

# `--ignore-scripts` keeps an unrelated package's postinstall out of this image. `bcryptjs` and
# `pg` are both pure JS, so nothing here needs a native build step.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @workspace/collect-api...

RUN pnpm --filter @workspace/collect-api run build

# Fail here, with a reason, rather than three steps later with a confusing "no such file" on a COPY.
# `tsc` exits 0 when an incremental build decides there is nothing to do, so a successful build
# command is not evidence that an artifact exists. Both things this image needs are checked.
RUN if [ ! -f artifacts/collect-api/dist/main.js ]; then \
      echo "BUILD PRODUCED NO ENTRY POINT — stale .tsbuildinfo, or tsc emitted nothing" >&2; \
      exit 1; \
    fi; \
    if [ ! -f artifacts/collect-api/dist/db/cli/migrate.js ]; then \
      echo "BUILD PRODUCED NO MIGRATION CLI — the pre-deploy migration would fail" >&2; \
      exit 1; \
    fi

# ── Stage 2: run ────────────────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS runtime

RUN corepack enable

WORKDIR /repo

# Manifests only, then a production install: no tsx, no vitest, no typescript.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY artifacts/collect-api/package.json ./artifacts/collect-api/package.json
# `--prod` is NOT sufficient to keep the test database out, which was measured rather than assumed.
#
# `drizzle-orm` declares `@electric-sql/pglite` as an OPTIONAL PEER dependency. Because this package
# lists pglite among its devDependencies (the test suite runs on it), pnpm resolves drizzle-orm to
# the peer-satisfied variant — the store path is literally
# `drizzle-orm@0.45.2_@electric-sql+pglite@0.5.4_...`. Pruning devDependencies does not undo that
# resolution, so a `--prod` install still materialised 26 MB of WebAssembly Postgres, 3054 files, in
# the production image. Verifying the image contents instead of trusting the flag is the only reason
# this was found.
#
# It is provably unreachable here: `drizzle-orm`'s entry point does not reference it, nothing in
# `dist/` imports it, and the compiled server was confirmed to boot with the package physically
# removed from the store — it loaded its whole module graph and reached the database connection. So
# it is removed explicitly. A test database inside a payments artifact is needless attack surface.
# The install and the prune are ONE layer on purpose. Split across two, the image measured
# byte-for-byte the same size: the install layer still carried the 26 MB and the `rm` merely added a
# whiteout above it. Layers are append-only, so deleted-but-still-downloaded is not removed — anything
# that must not ship has to be gone before the layer is committed.
#
# The guard looks for the real package directory, not for the name. pnpm encodes resolved peers into
# store directory names, so `drizzle-orm@0.45.2_@electric-sql+pglite@0.5.4_...` contains the string
# "pglite" while containing none of its code — a substring check reports a false failure here, as the
# first version of this guard did.
RUN pnpm install --frozen-lockfile --ignore-scripts --prod --filter @workspace/collect-api... \
 && rm -rf node_modules/.pnpm/@electric-sql+pglite@* \
 && if find node_modules/.pnpm -maxdepth 4 -type d -path '*@electric-sql/pglite' | grep -q .; then \
      echo "REFUSING TO SHIP: pglite is still present in the production image" >&2; exit 1; \
    fi \
 && pnpm store prune 2>/dev/null || true

COPY --from=builder /repo/artifacts/collect-api/dist ./artifacts/collect-api/dist

# The SQL migrations ship WITH the image, deliberately.
#
# Collect's database is reachable only over Railway's private network and its public TCP proxy stays
# disabled, so `*.railway.internal` does not resolve from an operator's laptop — migrations cannot be
# run from a checkout. They must run inside the Railway network, which means the migration CLI and
# its SQL files have to be present here. Use a Railway pre-deploy command:
#
#     node artifacts/collect-api/dist/db/cli/migrate.js
#
# It connects with COLLECT_MIGRATION_DATABASE_URL (schema owner), NOT the runtime
# COLLECT_DATABASE_URL, which authenticates as the restricted `collect_app` role precisely so that
# row-level security applies to it. See RAILWAY-SETUP.md §5.
COPY artifacts/collect-api/migrations ./artifacts/collect-api/migrations

WORKDIR /repo/artifacts/collect-api

# Railway injects PORT; the app reads it. Never hard-code a port here.
ENV NODE_ENV=production

# Migrations are NOT run by this command. Running DDL at container start would have every replica
# racing the same migration, and would need owner rights in the process that is supposed to hold
# only least-privilege ones. It is a separate, deliberate step — see the note above.
CMD ["node", "dist/main.js"]
