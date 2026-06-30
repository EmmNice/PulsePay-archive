# cache-bust: 2026-06-30 19:54
# CACHE_BUST=20260630210014
FROM node:20-slim

WORKDIR /app

# Install ALL dependencies (including devDeps needed for build)
COPY package*.json ./
RUN npm config set registry https://registry.npmjs.org/ && npm ci

# Copy full source — includes AppLockScreen.tsx and use-app-lock.ts
COPY . .

# Build frontend (vite) + backend (esbuild) -> produces dist/
RUN npm run build

# Remove dev dependencies after build
RUN npm prune --omit=dev

ENV NODE_ENV=production

EXPOSE 5000

CMD ["node", "dist/index.cjs"]
