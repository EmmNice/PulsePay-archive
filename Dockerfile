# cache-bust: 2026-07-07 10:15:00
FROM node:20-slim

WORKDIR /app

# tsx, vite, esbuild and @vitejs/plugin-react live in `dependencies` (not devDeps)
# so they install even when Railway sets NPM_CONFIG_PRODUCTION=true.
COPY package*.json ./
RUN npm config set registry https://registry.npmjs.org/ && npm ci --omit=optional

# Force Docker layer cache invalidation on deploy
ARG BUST=2026-07-07_10:15:00

COPY . .

# Build: Vite (frontend) + esbuild (backend) => dist/
RUN npm run build

# Copy standalone admin portal into dist so server can serve it
RUN cp server/admin-portal.html dist/admin-portal.html

# Prune only dev deps after build; the build tools stay (they're now in dependencies)
RUN npm prune --omit=dev

ENV NODE_ENV=production

EXPOSE 5000

CMD sh -c "node_modules/.bin/drizzle-kit push --config=drizzle.config.ts 2>/dev/null || true && node dist/index.cjs"
