# cache-bust: 2026-07-07 09:45:00
FROM node:20-slim

WORKDIR /app

# Install ALL dependencies (including devDeps needed for build)
COPY package*.json ./
# --include=dev is explicit: installs devDependencies regardless of NODE_ENV
RUN npm config set registry https://registry.npmjs.org/ && npm ci --include=dev

# Cache bust arg — changing this forces a clean rebuild of all layers
ARG BUST=2026-07-01_01:23:18

# Copy full source AFTER installing deps — uses Docker layer cache efficiently
COPY . .

# Build: Vite (frontend) + esbuild (backend) => dist/
RUN npm run build
# Copy standalone admin portal into dist so server can serve it
RUN cp server/admin-portal.html dist/admin-portal.html

# Prune dev deps after build to keep image small
RUN npm prune --omit=dev

ENV NODE_ENV=production

# Railway injects PORT env var — server reads it at runtime (default 5000)
EXPOSE 5000

# Run DB schema push first, then start the server
CMD sh -c "node_modules/.bin/drizzle-kit push --config=drizzle.config.ts 2>/dev/null || true && node dist/index.cjs"
