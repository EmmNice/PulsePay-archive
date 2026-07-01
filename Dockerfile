# cache-bust: 2026-07-01 00:11:07
FROM node:20-slim

WORKDIR /app

# Install ALL dependencies (including devDeps needed for build)
COPY package*.json ./
RUN npm config set registry https://registry.npmjs.org/ && npm ci

# Cache bust arg — changing this forces a clean rebuild of all layers
ARG BUST=2026-07-01_001107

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

CMD ["node", "dist/index.cjs"]
