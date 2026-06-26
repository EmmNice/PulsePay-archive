FROM node:20-slim AS builder

WORKDIR /app

COPY package*.json ./

# Force dev deps install so tsx and vite are available for the build
RUN NODE_ENV=development npm install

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
