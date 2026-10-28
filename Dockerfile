# PulsePay API + customer web app, for AWS ECS Fargate.
#
# Reproduces the Railway build in railway.toml step for step, so the same commit behaves the same
# on either host during the migration:
#   1. api-server (esbuild → artifacts/api-server/dist/)
#   2. customer web app with APP_TARGET=customer (never the admin console; see
#      docs/incident-2026-08-16-portal-swap.md)
#   3. copy the web build into artifacts/api-server/dist/public for Express to serve
#
# The full workspace stays in the image because the server bundle keeps some packages external
# (pg, pdfkit, fontkit, … in artifacts/api-server/build.mjs) and resolves them from node_modules
# at runtime, and it starts from the repository root exactly like Railway's startCommand.

FROM public.ecr.aws/docker/library/node:22.23.2-bookworm-slim AS build
WORKDIR /app
ENV CI=true
RUN corepack enable && corepack prepare pnpm@10.34.5 --activate
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @workspace/api-server run build
RUN APP_TARGET=customer BASE_PATH=/ PORT=3000 pnpm --filter @workspace/pulsepay-web run build \
 && cp -r artifacts/pulsepay-web/dist/public artifacts/api-server/dist/public

FROM public.ecr.aws/docker/library/node:22.23.2-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 8080
# Same entry point as railway.toml. SIGTERM reaches node directly (exec form), which is what
# src/shutdown.ts needs to drain in-flight requests on a deploy.
CMD ["node", "--enable-source-maps", "artifacts/api-server/dist/index.mjs"]
