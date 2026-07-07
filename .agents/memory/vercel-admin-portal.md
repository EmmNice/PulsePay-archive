---
name: Vercel admin-portal deployment
description: Why the Vercel build kept failing with "Exit handler never called!" and how it was fixed
---

# Vercel admin portal (separate from Railway)

**Architecture:** Railway hosts the COMPLETE app (frontend + API + admin backend) at pulsepay.com.ng — its Dockerfile runs `node script/build.mjs` (builds client via vite AND server via esbuild) and Express `serveStatic()` serves `dist/public`. Vercel is a SEPARATE deployment of the SAME React codebase serving only the admin portal: on Vercel hosts (`*.vercel.app` / `admin.pulsepay.com.ng`) `App.tsx` redirects `/` → `/admin-login`, and `queryClient.ts` points the API base at `https://pulsepay.com.ng` (Railway). Both platforms deploy from the SAME GitHub repo on every push — Railway via Dockerfile, Vercel via `vercel.json` (`buildCommand: npm run build:client`, `outputDirectory: dist/public`).

## The failure: `npm error Exit handler never called!`
Every Vercel deploy failed ~71s into the install on a 2-core builder, even with the build cache cleared. This is npm's OOM / version-instability crash — NOT a lockfile, cache, or postinstall problem (`npm install`/`npm ci` both succeed locally in ~11s on Node 20 / npm 10.8.2).

**Root cause:** `engines.node` was `">=20"` (unpinned), so Vercel fell back to its DEFAULT Node (22.x → npm 10.9.x), which triggers this npm crash on small build machines.

**Why:** an unpinned engines range lets the host pick a newer Node/npm than the one the project is actually tested against.

**How to apply:** pin `engines.node` to a concrete major (`"20.x"`) so Vercel/any host uses the same runtime as Railway + local. Also cap npm memory pressure on small builders via `--maxsockets=3` in the install command. If it still uses the wrong Node, the Vercel dashboard **Project Settings → Node.js Version** OVERRIDES the engines field — set it to 20.x there too.

## Secondary failure after Node pin: `npm run build:client exited with 127`
Once Node was pinned (install stopped crashing), the build failed with exit 127 (`vite: command not found`) even though vite + @vitejs/plugin-react are BOTH in `dependencies` (verified: a clean `NODE_ENV=production npm install` links `node_modules/.bin/vite` fine locally). Cause: the earlier mid-install crashes left a PARTIAL/corrupt `node_modules` in Vercel's cache; `npm install` restored it, saw packages "present," and skipped re-linking the missing vite bin.

**Real fix (npm ci alone did NOT fix the 127):** the 127 persisted even with `npm ci`, so the `.bin/vite` symlink is the fragile part on Vercel's builder. The fix that mirrors Railway (which ALWAYS succeeds): build the client via Vite's PROGRAMMATIC API instead of the `vite` CLI. Railway's `script/build.mjs` already does `import { build as viteBuild } from "vite"` — importing the package never depends on `node_modules/.bin/vite`. Created `script/build-client.mjs` (programmatic viteBuild) and changed the `build:client` npm script to `node script/build-client.mjs`. Vercel's `buildCommand` stays `npm run build:client` but now runs `node` (always in PATH) → programmatic vite → no CLI symlink dependency → no 127.

**Why:** exit 127 = shell "command not found" for the `vite` CLI; the `.bin/vite` symlink is not reliably resolvable on Vercel's builder. Importing vite as a module (like Railway does) bypasses the entire `.bin` PATH problem. Whenever a Vercel/CI build fails with 127 on a locally-working CLI tool, compare against the environment that DOES work and prefer the programmatic/module invocation.

Install command kept at `npm ci --no-audit --no-fund --maxsockets=3` (clean, complete, lockfile-exact tree; Node 20 pin prevents the earlier crash).

**Dead ends (don't repeat):** clearing the Vercel build cache, `--prefer-offline` (actively harmful — fails on clean builders with empty cache), `--no-save`/`npm install` (leaves stale cache unrepaired → 127), `--no-audit`/`--no-fund` (harmless but not the fix), chasing the lockfile or moving vite to devDeps.
