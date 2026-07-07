// Client-only production build using Vite's programmatic API.
//
// WHY: Vercel runs the frontend build via `npm run build:client`. Invoking the
// `vite` CLI (`vite build`) depends on the `node_modules/.bin/vite` symlink being
// present and resolvable on the builder — which intermittently is NOT the case on
// Vercel, producing `exited with 127` (command not found). Railway builds the same
// client successfully by importing Vite's build API directly in script/build.mjs,
// so we mirror that here. Importing the package sidesteps the CLI/.bin symlink
// entirely and uses the exact same code path that already works on Railway.
import { build as viteBuild } from "vite";
import { rm } from "fs/promises";

console.log("[build-client] building client via programmatic Vite API...");

// vite.config.ts sets root=client and build.outDir=dist/public with emptyOutDir,
// but clear it explicitly for a clean, deterministic output.
await rm("dist/public", { recursive: true, force: true });

await viteBuild();

console.log("[build-client] done → dist/public");
