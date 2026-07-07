# cache-bust: 2026-07-07 10:10:00
FROM node:20-slim

WORKDIR /app

COPY package*.json ./

# Railway injects NPM_CONFIG_PRODUCTION=true which causes npm to skip devDeps.
# Unset it explicitly before npm ci so ALL deps (including tsx, esbuild, vite) install.
RUN unset NPM_CONFIG_PRODUCTION NPM_CONFIG_OMIT \
  && npm config set registry https://registry.npmjs.org/ \
  && npm ci

# Force Docker layer cache invalidation on every deploy
ARG BUST=2026-07-07_10:10:00

# Copy full source AFTER installing deps
COPY . .

# Build: Vite (frontend) + esbuild (backend) => dist/
RUN unset NPM_CONFIG_PRODUCTION && npm run build

# Copy standalone admin portal into dist so server can serve it
RUN cp server/admin-portal.html dist/admin-portal.html

# Prune dev deps after build to keep image small
RUN npm prune --omit=dev

ENV NODE_ENV=production

# Railway injects PORT env var — server reads it at runtime (default 5000)
EXPOSE 5000

# Run DB schema push first, then start the server
CMD sh -c "node_modules/.bin/drizzle-kit push --config=drizzle.config.ts 2>/dev/null || true && node dist/index.cjs"
