FROM node:20-slim AS builder

WORKDIR /app

COPY package*.json ./

# --production=false forces ALL deps (including devDependencies) to install
# regardless of NODE_ENV or NPM_CONFIG_PRODUCTION environment variables.
# tsx and vite are devDeps needed to run the build script.
RUN npm install --production=false

COPY . .

RUN npm run build

# ── Production image ──────────────────────────────────────────────────────────
FROM node:20-slim

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY --from=builder /app/dist ./dist

EXPOSE 5000

CMD ["node", "dist/index.cjs"]
