import path from 'path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

import runtimeErrorOverlay from '@replit/vite-plugin-runtime-error-modal';

// PORT is required at runtime (dev server / preview) but not during `vite build`.
// Default to 3000 so CI / Railway build steps don't throw.
const rawPort = process.env.PORT;
const port = rawPort ? Number(rawPort) : 3000;
if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// BASE_PATH must be "/" for production Railway builds; Replit sets it via env.
const basePath = process.env.BASE_PATH ?? "/";

export default defineConfig({
  base: basePath,
  plugins: [
    react(),
    runtimeErrorOverlay(),
    ...(process.env.NODE_ENV !== 'production' &&
    process.env.REPL_ID !== undefined
      ? [
          await import('@replit/vite-plugin-cartographer').then((m) =>
            m.cartographer({
              root: path.resolve(import.meta.dirname, '..'),
            }),
          ),
          await import('@replit/vite-plugin-dev-banner').then((m) =>
            m.devBanner(),
          ),
        ]
      : []),
  ],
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
