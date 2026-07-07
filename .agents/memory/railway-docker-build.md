---
name: Railway Docker build — tsx not found
description: Why the production build script must run with plain node, not a devDependency binary
---

# Railway Docker build reliability

**Rule:** The production build must run via `node script/build.mjs` (plain ESM run by node), NOT `tsx script/build.ts` or any `node_modules/.bin/<tool>` binary.

**Why:** Railway's `node:20-slim` build environment did not reliably expose the `tsx` binary on PATH during `npm run build`, even after `npm ci --include=dev`, `ENV NODE_ENV=development`, `ENV NPM_CONFIG_PRODUCTION=false`, and a committed `.npmrc production=false`. Every build failed with `sh: 1: tsx: not found`. Local clean-env simulation installed tsx fine, so it was environment-specific to Railway's image — not an npm-config problem. Depending on a binary symlink in PATH was the fragile part. `script/build.ts` was already pure ESM (only `import` statements, no TS syntax), so it renames to `.mjs` verbatim and runs with node, which is always present.

**How to apply:**
- Keep the build entry as a `.mjs` run by `node`. Don't reintroduce `tsx`/`ts-node` into the build command.
- `vite` + `esbuild` are imported programmatically by the build script, so they must be installed at build time (they're in `dependencies`; `npm ci --include=dev` also covers them).
- Runtime `CMD` runs `drizzle-kit push` at container start for migrations. `drizzle-kit` (and `tsx`, which drizzle-kit may need to read the TS config) MUST be in `dependencies`, not `devDependencies`, or `npm prune --production` strips them and migrations silently no-op (masked by `|| true`).
- npm prune recomputes the prod tree from `package.json` dependencies, so moving a package to `dependencies` is enough to keep it after prune (lockfile root entry must be moved too or `npm ci` sync check fails).
