FROM node:20-slim

WORKDIR /app

# Railway injects NPM_CONFIG_PRODUCTION=true into the build environment, which
# would skip devDependencies. Force full installs at the image-layer level.
ENV NODE_ENV=development
ENV NPM_CONFIG_PRODUCTION=false

# Copy manifests + .npmrc (also sets production=false) before installing.
COPY package.json package-lock.json .npmrc ./

# Install all dependencies. vite + esbuild (imported by the build script) live
# in `dependencies`, so they install regardless of production flags.
RUN npm ci --include=dev

# Copy source. **/node_modules in .dockerignore keeps nested node_modules out so
# COPY never clobbers the freshly installed node_modules above.
COPY . .

# Build with plain `node` — the build script is pure ESM (script/build.mjs) and
# needs no tsx binary. It calls vite + esbuild programmatically from node_modules.
RUN node script/build.mjs

# Copy standalone admin portal into the build output
RUN cp server/admin-portal.html dist/admin-portal.html

# Strip dev tools now that compilation is complete
RUN npm prune --production

ENV NODE_ENV=production
EXPOSE 5000

# Start the server directly. Schema changes are applied idempotently at runtime
# by ensureNewColumns() in server/index.ts — we intentionally do NOT run
# `drizzle-kit push` here because it can block on an interactive prompt in a
# non-TTY container and hang the boot forever.
CMD ["node", "dist/index.cjs"]
