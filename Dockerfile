FROM node:20-slim AS builder

WORKDIR /app

# Copy .npmrc first — it sets production=false so npm ALWAYS installs
# devDependencies (tsx, vite) regardless of NODE_ENV or Railway env vars
COPY .npmrc package*.json ./
RUN npm install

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
