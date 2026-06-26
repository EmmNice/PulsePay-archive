FROM node:20-slim AS builder

WORKDIR /app

# Force development mode so npm installs ALL deps including devDependencies
# (tsx and vite are devDeps — required to run the build script)
ENV NODE_ENV=development

COPY package*.json ./
RUN npm install

COPY . .
RUN npm run build

# ── Production image ──────────────────────────────────────────────────────────
FROM node:20-slim

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm install --omit=dev

COPY --from=builder /app/dist ./dist

EXPOSE 5000

CMD ["node", "dist/index.cjs"]
