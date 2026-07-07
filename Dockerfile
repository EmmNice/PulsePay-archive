FROM node:20-slim

WORKDIR /app

# ── Step 1: force development mode for the entire install + build phase ──────
# Railway injects NPM_CONFIG_PRODUCTION=true into the build environment.
# Setting NODE_ENV=development and NPM_CONFIG_PRODUCTION=false here at the
# image-layer level overrides that injection for every subsequent RUN step.
ENV NODE_ENV=development
ENV NPM_CONFIG_PRODUCTION=false

# Copy manifests + .npmrc (which also sets production=false) so npm ci has
# the correct config before the first package is downloaded.
COPY package.json package-lock.json .npmrc ./

# ── Step 2: install ALL dependencies (dev + prod) ────────────────────────────
# --include=dev is an explicit command-line flag (highest npm config priority)
# that overrides any stale env/config that slips through.
# tsx, vite, esbuild and @vitejs/plugin-react are also in `dependencies` as a
# final safety net — they install regardless of production flags.
RUN npm ci --include=dev

# Copy source files. **/node_modules in .dockerignore excludes both the root
# and any nested node_modules (e.g. artifacts/mockup-sandbox/node_modules) so
# COPY never overwrites the freshly installed node_modules above.
COPY . .

# ── Step 3: compile the app ──────────────────────────────────────────────────
# npm run prepends node_modules/.bin to PATH, so `tsx` resolves correctly
# without relying on a hardcoded symlink path.
RUN npm run build

# Copy standalone admin portal into the build output
RUN cp server/admin-portal.html dist/admin-portal.html

# ── Step 4: strip dev tools now that compilation is complete ─────────────────
RUN npm prune --production

# ── Runtime ──────────────────────────────────────────────────────────────────
ENV NODE_ENV=production
EXPOSE 5000

CMD sh -c "node_modules/.bin/drizzle-kit push --config=drizzle.config.ts 2>/dev/null || true && node dist/index.cjs"
