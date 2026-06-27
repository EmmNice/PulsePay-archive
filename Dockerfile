FROM node:20-slim AS builder

WORKDIR /app

COPY package*.json package-lock.json ./
# npm ci reads package-lock.json directly — no dep resolution, no memory crash.
# --include=dev ensures tsx and vite (devDeps) are installed for the build step.
RUN npm ci --include=dev

COPY . .
RUN npm run build

# ── Production image ──────────────────────────────────────────────────────────
FROM node:20-slim

WORKDIR /app

COPY package*.json package-lock.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist

EXPOSE 5000

CMD ["node", "dist/index.cjs"]
