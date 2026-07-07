FROM node:20-slim

WORKDIR /app

# Cache-bust: changing this value forces Railway to re-run npm install fresh.
# Last busted: 2026-07-07T10:30:00Z
ARG CACHEBUST=2026-07-07T10:30:00Z

# Copy manifests
COPY package.json package-lock.json ./

# 1. Install ALL dependencies including devDeps (tsx, vite, esbuild needed for build)
RUN npm ci --include=dev

# Copy source files (.dockerignore excludes node_modules so the installed modules are preserved)
COPY . .

# 2. Run the build step while tools are present
RUN npm run build

# Copy standalone admin portal
RUN cp server/admin-portal.html dist/admin-portal.html

# 3. Clean up devDependencies now that the build is finished
RUN npm prune --production

ENV NODE_ENV=production
EXPOSE 5000

CMD sh -c "node_modules/.bin/drizzle-kit push --config=drizzle.config.ts 2>/dev/null || true && node dist/index.cjs"
