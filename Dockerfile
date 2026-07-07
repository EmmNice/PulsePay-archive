FROM node:20-slim

WORKDIR /app

# Step 1: Copy manifests first (enables Docker layer caching of node_modules)
COPY package.json package-lock.json ./

# Step 2: Install ALL dependencies.
# tsx, vite, esbuild and @vitejs/plugin-react are in `dependencies` (not devDeps),
# so they are always installed regardless of NODE_ENV or NPM_CONFIG_PRODUCTION.
# No --omit=dev flag here — we need build tools available for the next step.
RUN npm ci

# Step 3: Copy the rest of the source files
COPY . .

# Step 4: Build while dev tools are still present
RUN npm run build

# Step 5: Copy the standalone admin portal into the built output
RUN cp server/admin-portal.html dist/admin-portal.html

# Step 6: Prune devDependencies AFTER the build is complete
RUN npm prune --omit=dev

# Runtime config
ENV NODE_ENV=production
EXPOSE 5000

CMD sh -c "node_modules/.bin/drizzle-kit push --config=drizzle.config.ts 2>/dev/null || true && node dist/index.cjs"
