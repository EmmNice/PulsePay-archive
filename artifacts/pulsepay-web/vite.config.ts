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
 * Refuse to build a bundle that cannot say which product it is.
 *
 * `VITE_ADMIN_PORTAL` decides whether `/` renders the customer landing page or the
 * admin login. It used to be optional, and an unset value silently meant "customer
 * app" — so a deployment that simply forgot the variable would build the consumer
 * product, and a deployment that set it in the wrong place would build the admin
 * console. Both happened at once: the customer domain served the admin login while
 * the admin domain served the customer landing page.
 *
 * Requiring the value explicitly means the failure is a red build, in the
 * deployment that got it wrong, instead of a silently transposed application in
 * production. Only `vite build` is gated; `vite dev` defaults to the customer app,
 * which is what a developer running the app locally wants.
 *
 * See docs/incident-2026-08-16-portal-swap.md.
 */
const adminPortalFlag = process.env.VITE_ADMIN_PORTAL;
const isBuild = process.argv.includes("build");

if (isBuild && adminPortalFlag !== "true" && adminPortalFlag !== "false") {
  throw new Error(
    `VITE_ADMIN_PORTAL must be set to "true" or "false" for a production build, ` +
      `but it was ${adminPortalFlag === undefined ? "not set" : `"${adminPortalFlag}"`}.\n\n` +
      `It decides whether "/" renders the admin login or the customer landing page:\n` +
      `  VITE_ADMIN_PORTAL=true   → admin portal   (admin.pulsepay.com.ng, Vercel)\n` +
      `  VITE_ADMIN_PORTAL=false  → customer app   (pulsepay.com.ng, Railway)\n\n` +
      `Both values are pinned in vercel.json and railway.toml. If you are seeing ` +
      `this, the build is not running through either of them.`,
  );
}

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
