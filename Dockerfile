# cache-bust: 2026-06-30 23:16:54
FROM node:20-slim

WORKDIR /app

# Install ALL dependencies (including devDeps needed for build)
COPY package*.json ./
RUN npm config set registry https://registry.npmjs.org/ && npm ci

# Cache bust arg — changing this invalidates the COPY layer
ARG BUST=20260630_231654

# Copy full source — includes all latest fixes
COPY . .

# Build frontend (vite) + backend (esbuild) -> produces dist/
RUN npm run build

# Remove dev dependencies after build
RUN npm prune --omit=dev

ENV NODE_ENV=production

EXPOSE 5000

CMD ["node", "dist/index.cjs"]
