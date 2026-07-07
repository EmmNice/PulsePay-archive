FROM node:20-slim

WORKDIR /app

# Override Railway's NPM_CONFIG_PRODUCTION=true injection at the image layer level.
# ENV in a Dockerfile takes precedence over the build system's external env vars
# for all subsequent RUN steps.
ENV NPM_CONFIG_PRODUCTION=false

# Copy package manifests AND .npmrc so npm ci reads production=false from config too.
# (Belt-and-suspenders: ENV above already handles this, .npmrc is a second layer.)
COPY package.json package-lock.json .npmrc ./

# Install everything — tsx, vite, esbuild are in `dependencies` (not devDeps),
# so they install in any mode. NPM_CONFIG_PRODUCTION=false removes the last doubt.
RUN npm ci

# Copy source files. **/node_modules in .dockerignore ensures nested node_modules
# (e.g. artifacts/mockup-sandbox/node_modules) are also excluded, so COPY never
# overwrites the clean node_modules npm ci just built.
COPY . .

# Build: tsx is resolved via PATH (npm run prepends node_modules/.bin to PATH).
# The build script uses `tsx script/build.ts` — no hardcoded symlink path.
RUN npm run build

# Copy standalone admin portal
RUN cp server/admin-portal.html dist/admin-portal.html

# Strip devDependencies for a smaller runtime image
RUN npm prune --production

ENV NODE_ENV=production
EXPOSE 5000

CMD sh -c "node_modules/.bin/drizzle-kit push --config=drizzle.config.ts 2>/dev/null || true && node dist/index.cjs"
