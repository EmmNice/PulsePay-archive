FROM node:20-slim

WORKDIR /app

COPY package*.json ./

# Install ALL deps (including devDependencies) so the build can run
RUN npm install --include=dev

COPY . .

RUN npm run build

# Prune dev deps after build to keep the image lean
RUN npm prune --production

EXPOSE 5000

CMD ["node", "dist/index.cjs"]
