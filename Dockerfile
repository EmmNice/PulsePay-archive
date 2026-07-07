# cache-bust: 2026-07-07 10:00:00
FROM node:20-slim

WORKDIR /app

# Install ALL dependencies including devDeps needed for build.
# NODE_ENV=development overrides any build-system-injected NODE_ENV=production
# that would otherwise cause npm to skip devDependencies.
COPY package*.json ./
RUN NODE_ENV=development npm config set registry https://registry.npmjs.org/ \
  && NODE_ENV=development npm ci

# Force Docker layer cache invalidation on every deploy
ARG BUST=2026-07-07_10:00:00

# Copy full source AFTER installing deps
COPY . .

# Build: Vite (frontend) + esbuild (backend) => dist/
RUN NODE_ENV=development npm run build

# Copy standalone admin portal into dist so server can serve it
RUN cp server/admin-portal.html dist/admin-portal.html

# Prune dev deps after build to keep image small
RUN npm prune --omit=dev

ENV NODE_ENV=production

# Railway injects PORT env var — server reads it at runtime (default 5000)
EXPOSE 5000

# Run DB schema push first, then start the server
CMD sh -c "node_modules/.bin/drizzle-kit push --config=drizzle.config.ts 2>/dev/null || true && node dist/index.cjs"
