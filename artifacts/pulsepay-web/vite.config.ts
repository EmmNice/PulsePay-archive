import path from 'path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

// PORT is required at runtime (dev server / preview) but not during `vite build`.
// Default to 3000 so CI / Railway build steps don't throw.
const rawPort = process.env.PORT;
const port = rawPort ? Number(rawPort) : 3000;
if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// Serve from the domain root unless a deployment overrides it.
const basePath = process.env.BASE_PATH ?? "/";

/*
 * Which of the two applications this build produces.
 *
 * The customer app and the admin console are separate entry points with separate
 * bundles. `APP_TARGET` selects one, and it is required for a production build:
 * refusing to guess is the point. An earlier version of this made the choice
 * optional and defaulted to the customer app, so a deployment that forgot the
 * variable silently built the wrong product — which is how the admin domain came to
 * serve the customer landing page while the customer domain served the admin login.
 *
 * `vite dev` defaults to the customer app, which is what a developer wants locally.
 *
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
      `  APP_TARGET=customer  → customer app   (pulsepay.com.ng, Railway)\n` +
      `  APP_TARGET=admin     → admin console  (admin.pulsepay.com.ng, Vercel)\n\n` +
      `Both values are pinned in railway.toml and vercel.json. If you are seeing ` +
      `this, the build is not running through either of them.`,
  );
}

const appTarget: AppTarget = (rawTarget as AppTarget) ?? "customer";

/*
 * The two aliases that make the separation an property of the artifact rather than
 * of control flow.
 *
 * `@app-root` is the application root component, and `@admin-headers` is the admin
 * bearer-token provider. Each resolves to exactly one module, so the other target's
 * code has no path into the import graph and Rollup cannot emit it. Tree-shaking is
 * not relied on: the module is never reachable in the first place.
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

export default defineConfig({
  base: basePath,
  plugins: [react()],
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
    // The app previously shipped as a single ~1.8 MB chunk, so every customer
    // downloaded the 5,000-line admin console, the charting library and every
    // screen before the login form could paint. Vendor libraries are split out
    // so they cache independently of application code, and route components are
    // lazy-loaded in App.tsx so a customer only fetches the screens they open.
    // No manualChunks. Two attempts at hand-splitting vendors both introduced
    // runtime faults, because several dependencies touch the React namespace
    // during module evaluation:
    //
    //   - Splitting react/react-dom into their own chunk broke the app outright
    //     with "Cannot set properties of undefined (setting 'Children')", since
    //     evaluation order between sibling chunks is not guaranteed.
    //   - lucide-react also assigns onto that namespace, so isolating it car‑
    //     ries the same hazard.
    //   - Naming recharts as a chunk made Rollup hoist it into a shared chunk
    //     that Vite then module-preloaded from the entry, putting ~390 KB back
    //     on the critical path for a library only two lazy routes use.
    //
    // Rollup's automatic splitting already isolates the heavy leaves correctly
    // once routes are lazy-loaded, and it orders them safely. The large win here
    // comes from the route-level `lazy()` boundaries in App.tsx, not from
    // hand-tuning vendor chunks.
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
