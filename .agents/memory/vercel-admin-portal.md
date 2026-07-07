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

**Dead ends (don't repeat):** clearing the Vercel build cache, `--prefer-offline` (actively harmful — fails on clean builders with empty cache), `--no-audit`/`--no-fund` (harmless but not the fix), chasing the lockfile.
