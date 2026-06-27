FROM node:20-slim

WORKDIR /app

# Install production dependencies only — no tsx/vite needed, no build step
COPY package*.json package-lock.json .npmrc ./
RUN npm config set registry https://registry.npmjs.org/ && npm ci --omit=dev

# Copy pre-built server + frontend (built in CI, committed to repo)
COPY dist/ ./dist/

ENV NODE_ENV=production

EXPOSE 5000

CMD ["node", "dist/index.cjs"]
