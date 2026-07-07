FROM node:20-slim

WORKDIR /app

# Railway injects NPM_CONFIG_PRODUCTION=true into the build environment, which
# causes npm to omit devDependencies regardless of flags passed on the command line.
# Setting it here with ENV creates an image layer that takes precedence over any
# external build-environment variable for all subsequent RUN steps.
ENV NPM_CONFIG_PRODUCTION=false

# Copy manifests and install ALL dependencies (dev + prod).
# tsx, vite, and esbuild are required to compile the app in the next step.
COPY package.json package-lock.json ./
RUN npm ci

# Copy source (node_modules is excluded by .dockerignore)
COPY . .

# Build frontend (Vite) + backend (esbuild) via tsx
RUN npm run build

# Copy standalone admin portal into dist
RUN cp server/admin-portal.html dist/admin-portal.html

# Remove devDependencies now that the build is complete
RUN npm prune --production

# Switch to production at runtime (not at build time)
ENV NODE_ENV=production
EXPOSE 5000

CMD sh -c "node_modules/.bin/drizzle-kit push --config=drizzle.config.ts 2>/dev/null || true && node dist/index.cjs"
