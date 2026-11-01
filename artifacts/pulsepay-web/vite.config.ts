import path from 'path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
// @ts-expect-error -- plain ESM module, intentionally untyped
import { SHELLS } from './shell/shells.mjs';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

// PORT is only needed by the dev server and preview; default to 3000 so `vite build` works without it.
const rawPort = process.env.PORT;
const port = rawPort ? Number(rawPort) : 3000;
if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// Serve from the domain root unless a deployment overrides it.
const basePath = process.env.BASE_PATH ?? "/";

/*
 * Which application this build produces. `APP_TARGET` is required for production builds so a
 * missing variable cannot silently build the wrong product; `vite dev` defaults to the customer app.
 * See docs/deployments.md and docs/incident-2026-08-16-portal-swap.md.
 */
const APP_TARGETS = ["customer", "admin"] as const;
type AppTarget = (typeof APP_TARGETS)[number];

const isBuild = process.argv.includes("build");
const rawTarget = process.env.APP_TARGET;

if (isBuild && !APP_TARGETS.includes(rawTarget as AppTarget)) {
  throw new Error(
    `APP_TARGET must be "customer" or "admin" for a production build, but it was ` +
      `${rawTarget === undefined ? "not set" : `"${rawTarget}"`}.\n\n` +
      `  APP_TARGET=customer  → customer app   (pulsepay.com.ng)\n` +
      `  APP_TARGET=admin     → admin console  (admin.pulsepay.com.ng, Vercel)\n\n` +
      `Both values are pinned: customer in the Dockerfile, admin in the AWS admin build. If you are seeing ` +
      `this, the build is not running through either of them.`,
  );
}

const appTarget: AppTarget = (rawTarget as AppTarget) ?? "customer";

/**
 * Inject the target's pre-React HTML shell and emit the matching `theme-init.js`.
 *
 * `index.html` is shared and paints before any JavaScript, so each target needs its own shell.
 * `theme-init.js` is emitted rather than served from `public/` so only the right one ships, and
 * production CSP (`script-src 'self'`, no `'unsafe-inline'`) rules out inlining it.
 */
function shellPlugin(target: AppTarget): Plugin {
  const shell = SHELLS[target];
  return {
    name: "pulsepay-shell",
    transformIndexHtml(html) {
      return html
        .replace("<!--PULSEPAY_SHELL_STYLE-->", `<style>${shell.style}\n    </style>`)
        .replace("<!--PULSEPAY_SHELL_BODY-->", shell.body.trim());
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "theme-init.js",
        source: shell.themeInit,
      });
    },
    /*
     * The dev server does not run `generateBundle`, so serve `/theme-init.js` from memory there.
     */
    configureServer(server) {
      server.middlewares.use("/theme-init.js", (_req, res) => {
        res.setHeader("Content-Type", "application/javascript");
        res.end(shell.themeInit);
      });
    },
  };
}

/**
 * Emit Cloudflare Pages `_headers` and `_redirects` for the admin target only.
 *
 * The admin console is a static SPA with no server, so its security headers live here in the
 * build output instead of a hosting dashboard, mirroring the customer CSP. Emitting them keeps
 * them out of the customer artifact. `vercel.json` stays so the cutover can be rolled back.
 */
function cloudflarePagesPlugin(target: AppTarget): Plugin {
  // Matches the API server's production buildCsp(). connect-src https: allows the cross-origin
  // API call (see docs/deployments.md).
  const csp = [
    `default-src 'self'`,
    `script-src 'self'`,
    `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`,
    `font-src 'self' https://fonts.gstatic.com`,
    `img-src 'self' data: https:`,
    `connect-src 'self' https:`,
    `frame-ancestors 'none'`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `upgrade-insecure-requests`,
  ].join("; ");

  const headers = [
    // Content-hashed assets never change under one URL, so cache them for a year.
    "/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
    // index.html and theme-init.js have fixed URLs but change every deploy, so never cache them.
    // A stale index.html points at chunk hashes that no longer exist.
    "/index.html",
    "  Cache-Control: no-cache, no-store, must-revalidate",
    "",
    "/theme-init.js",
    "  Cache-Control: no-cache, no-store, must-revalidate",
    "",
    // The headers the customer origin sets at runtime, applied to every response.
    "/*",
    `  Content-Security-Policy: ${csp}`,
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: strict-origin-when-cross-origin",
    "  Permissions-Policy: geolocation=(), microphone=(), camera=(), payment=()",
    "  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload",
    "",
  ].join("\n");

  // SPA fallback. Cloudflare Pages serves real files first, so this cannot shadow /assets/*.
  const redirects = "/*    /index.html    200\n";

  return {
    name: "pulsepay-cloudflare-pages",
    generateBundle() {
      if (target !== "admin") return;
      this.emitFile({ type: "asset", fileName: "_headers", source: headers });
      this.emitFile({ type: "asset", fileName: "_redirects", source: redirects });
    },
  };
}

/*
 * `@app-root` (root component) and `@admin-headers` (admin bearer-token provider) each resolve to
 * one module per target, so the other target's code is never in the import graph.
 */
const targetAliases: Record<AppTarget, Record<string, string>> = {
  customer: {
    "@app-root": path.resolve(import.meta.dirname, "src/CustomerApp.tsx"),
    "@admin-headers": path.resolve(import.meta.dirname, "src/lib/adminHeaders.customer.ts"),
  },
  admin: {
    "@app-root": path.resolve(import.meta.dirname, "src/AdminApp.tsx"),
    "@admin-headers": path.resolve(import.meta.dirname, "src/lib/adminHeaders.admin.ts"),
  },
};

/**
 * The commit this bundle was built from, to compare crash reports against `/api/health`'s `commit`.
 *
 * Falls back to "dev" when GIT_COMMIT_SHA is not set.
 */
const buildId = (process.env.GIT_COMMIT_SHA ?? '').slice(0, 7) || 'dev';

export default defineConfig({
  base: basePath,
  define: {
    // `define` substitutes raw text, so the value must be quoted.
    __PULSEPAY_BUILD__: JSON.stringify(buildId),
  },
  plugins: [react(), shellPlugin(appTarget), cloudflarePagesPlugin(appTarget)],
  css: {
    postcss: {
      plugins: [tailwindcss, autoprefixer],
    },
  },
  resolve: {
    alias: {
      ...targetAliases[appTarget],
      '@': path.resolve(import.meta.dirname, 'src'),
      '@assets': path.resolve(
        import.meta.dirname,
        '..',
        '..',
        'attached_assets',
      ),
    },
    dedupe: ['react', 'react-dom'],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist/public'),
    emptyOutDir: true,
    // Route components are lazy-loaded in App.tsx. No manualChunks: several dependencies
    // (react, lucide-react) touch the React namespace at module evaluation, and splitting them
    // breaks evaluation order. Naming recharts as a chunk also got it preloaded from the entry.
    chunkSizeWarningLimit: 800,
  },
  server: {
    port,
    strictPort: true,
    host: '0.0.0.0',
    allowedHosts: true,
    fs: {
      strict: false,
    },
  },
  preview: {
    port,
    host: '0.0.0.0',
    allowedHosts: true,
  },
});
