import { defineConfig, transformWithEsbuild as esbuildTransform, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const MOBILE = path.resolve(__dirname, "..");

/**
 * A throwaway harness for LOOKING at the mobile components in a browser.
 *
 * ## Why this exists
 *
 * I had been telling the customer "there is no React Native renderer here" and
 * shipping card artwork verified only by type-checking. That is true of a device
 * build and false of the components themselves: `react-native-web` is already a
 * dependency of this app, and every native module the card visuals touch —
 * `expo-linear-gradient`, `react-native-svg`, `@expo/vector-icons` — ships a web
 * implementation. The pixels were reachable all along, so claiming otherwise was a
 * failure of effort rather than a limitation of the environment.
 *
 * ## What it does and does NOT prove
 *
 * `react-native-web` compiles StyleSheet to CSS, so it is not Yoga on real
 * hardware. Shadows, `aspectRatio` rounding, and font metrics can all differ.
 *
 * What it DOES verify is exactly what was at risk on this card: whether the EMV
 * chip reads as a chip, whether the 16-digit PAN fits on one line at
 * `letterSpacing: 2.4`, whether the four-column bottom row (holder / expiry / CVV
 * / network mark) collides at phone width, and whether the gradient reads as
 * brushed metal or as flat colour. Those are layout and composition questions, and
 * CSS answers them well enough to catch a mistake.
 *
 * It must NOT be presented to the customer as "tested on a device".
 *
 * ## Why it lives inside the mobile package
 *
 * pnpm gives each package an isolated `node_modules`. A harness in the repo root
 * cannot resolve `react`, `react-dom` or `react-native-web` at all; from here they
 * resolve normally.
 *
 * Gitignored. This is a development tool, not part of the app.
 */
/**
 * Transform JSX that lives inside `.js` files in node_modules.
 *
 * Several Expo and RN packages ship JSX in files named `.js` — `expo-linear-gradient`
 * renders `<NativeLinearGradient/>` from `LinearGradient.js`, for example. esbuild can
 * be told to treat `.js` as JSX (see `optimizeDeps.esbuildOptions`), but that only
 * applies to PRE-BUNDLED dependencies, and these are deliberately excluded from
 * pre-bundling so the aliases apply. During `vite build` they therefore reach Rollup
 * raw, which parses `.js` as plain JavaScript and fails on the first `<`.
 *
 * Metro does not hit this because it runs Babel over node_modules by default.
 */
function jsxInNodeModules(): Plugin {
  return {
    name: "harness:jsx-in-node-modules",
    enforce: "pre",
    async transform(code, id) {
      if (!id.includes("node_modules")) return null;
      if (!/\.js($|\?)/.test(id)) return null;
      // Cheap guard: only pay for the transform on files that actually contain JSX.
      if (!/<[A-Za-z]/.test(code)) return null;
      // Signature is (code, filename, options) — the filename is positional.
      const result = await esbuildTransform(code, id, {
        loader: "jsx",
        jsx: "automatic",
      });
      return { code: result.code, map: result.map };
    },
  };
}

export default defineConfig({
  root: __dirname,
  plugins: [jsxInNodeModules(), react()],
  /*
   * `__DEV__`, which Metro injects and Vite does not.
   *
   * Several Expo packages read it at module scope — `expo-modules-core` does
   * `if (__DEV__ && typeof process.env.EXPO_OS === "undefined")` — so the SSR bundle threw
   * `ReferenceError: __DEV__ is not defined` on import as soon as the harness rendered a component
   * whose graph reached one. The card scenes never did, which is why this only surfaced when the PIN
   * scene pulled in the biometric hook.
   *
   * `false`, because a render harness is checking production layout. `true` would additionally enable
   * dev-only warnings and prop validation, which is noise here and can change nothing about geometry.
   */
  define: { __DEV__: "false" },
  resolve: {
    alias: [
      // The whole point: RN primitives resolve to their DOM implementations.
      { find: /^react-native$/, replacement: "react-native-web" },
      /*
       * react-native-svg, pinned to its WEB build.
       *
       * Its package `main` points at the native implementation, which imports
       * `react-native` — Flow-typed source esbuild cannot parse. The package ships
       * a `ReactNativeSVG.web.js` beside it that renders real `<svg>` elements
       * instead, but nothing selects it here: `extensions` ordering only applies to
       * extensionless imports, and this is a bare package specifier. Metro picks it
       * via its own platform resolution; Vite has to be told.
       */
      {
        find: /^react-native-svg$/,
        replacement: require.resolve("react-native-svg/lib/module/ReactNativeSVG.web.js", {
          paths: [MOBILE],
        }),
      },
      /*
       * `@expo/vector-icons`, shimmed.
       *
       * It pulls in expo-font -> expo-modules-core, which does
       * `import { TurboModuleRegistry } from 'react-native'`. That export is the
       * native module bridge and does not exist in react-native-web, so the real
       * package genuinely cannot load in a browser.
       *
       * The shim uses Feather's own path data at the same viewBox and stroke width,
       * so icons occupy the correct space. See the file for why substituting them
       * does not weaken what this harness is checking.
       */
      { find: /^@expo\/vector-icons$/, replacement: path.resolve(__dirname, "vector-icons-shim.tsx") },
      /*
       * `expo-router`, shimmed to inert navigation.
       *
       * It is published as CommonJS and defines `exports` at module scope, which in this ESM
       * bundle throws `exports is not defined in ES module scope` — and because there is ONE
       * bundle, that failure takes down every scene rather than just the one that imported it.
       *
       * Any component with a "View subscriptions" or "Done" button reaches it. Navigation is the
       * one thing this harness can never exercise anyway: no navigator is mounted and there is
       * nowhere to go. See the shim for why substituting it verifies nothing less.
       */
      { find: /^expo-router$/, replacement: path.resolve(__dirname, "expo-router-shim.ts") },
      /*
       * `lib/secureStorage`, shimmed to an in-memory Map.
       *
       * It reaches for expo-secure-store (Keychain / Keystore), which lands back on
       * expo-modules-core and TurboModuleRegistry. Every call is behind a dynamic
       * `import()`, but esbuild's dependency scan follows those too, so the whole
       * graph fails to build.
       *
       * `ThemeContext` reads the appearance preference through it and `useColors`
       * reads ThemeContext — so without this, nothing that calls `useColors` renders
       * at all, which is every component worth looking at. Storage is not what this
       * harness verifies.
       *
       * MUST come before the general `@/` rule below: Vite applies aliases in order.
       */
      {
        find: /^@\/lib\/secureStorage$/,
        replacement: path.resolve(__dirname, "secure-storage-shim.ts"),
      },
      /*
       * `useScreenLayout`, pinned to Android.
       *
       * `computeScreenLayout` branches on the platform and the `web` branch carries different numbers
       * — `tabBarClearance` is 34 there against 106 on Android. Under react-native-web `Platform.OS`
       * is `'web'`, so without this every measurement of native edge spacing is taken from a code
       * path no handset runs.
       *
       * This is not cosmetic for the harness: the first measurement of the card-gate PIN sheet
       * reported the 0 key 56px behind the tab bar WITH the fix applied, because the panel had
       * reserved the web value. Broken and fixed measure identically on that branch.
       *
       * MUST come before the general `@/` rule below: Vite applies aliases in order.
       */
      {
        find: /^@\/hooks\/useScreenLayout$/,
        replacement: path.resolve(__dirname, "screen-layout-shim.ts"),
      },
      // The app's own path alias.
      { find: /^@\//, replacement: `${MOBILE}/` },
    ],
    /*
     * `.web.*` FIRST, which is the whole mechanism react-native-web relies on.
     *
     * Packages like react-native-svg ship both a native implementation (which
     * imports `react-native` — Flow-typed source no plain bundler can parse) and a
     * `.web.js` sibling that imports `react-native-web` instead. Without `.web.js`
     * ahead of `.js` here, the native file wins and esbuild dies on the Flow
     * syntax. This is the same resolution order Metro applies for the web target.
     */
    extensions: [
      ".web.tsx",
      ".web.ts",
      ".web.jsx",
      ".web.js",
      ".tsx",
      ".ts",
      ".jsx",
      ".js",
      ".json",
    ],
  },
  /*
   * Bundle every dependency into the SSR output instead of externalising it.
   *
   * Vite leaves node_modules external for SSR by default, so node would load
   * `expo-linear-gradient/build/LinearGradient.js` directly — raw JSX in a `.js`
   * file, which node cannot parse. Inlining them routes each one through the
   * `jsxInNodeModules` transform above, and through the react-native → react-native-web
   * alias, which is the entire point of this harness.
   */
  ssr: { noExternal: true },
  optimizeDeps: {
    include: ["react", "react-dom", "react-dom/client", "react-native-web"],
    /*
     * RN-ecosystem packages are deliberately NOT pre-bundled.
     *
     * esbuild's pre-bundle pass does its own module resolution and does not honour
     * the aliases above, so including them here made it follow each package's
     * native entry point straight back into Flow-typed `react-native` source and
     * die. Excluding them routes each import through Vite's normal transform
     * pipeline, where the aliases apply.
     */
    exclude: ["react-native-svg", "@expo/vector-icons", "expo-linear-gradient"],
    // Expo packages ship JSX inside .js files, which esbuild will not parse as JSX
    // unless told to.
    esbuildOptions: { loader: { ".js": "jsx" } },
  },
  server: { port: 5199, strictPort: true },
  /*
   * A SINGLE self-contained HTML file.
   *
   * Each sandbox command runs in its own PID and network namespace and the browser
   * automation runs outside the sandbox entirely, so a dev server on localhost is
   * unreachable from it. Inlining every asset means the built page can be handed to
   * the browser directly as a string, with no server and no file access involved.
   */
  build: {
    // SSR: a node-runnable bundle that emits render.html. See ssr.tsx for why the
    // check is done by server-rendering rather than by loading a browser bundle.
    ssr: path.resolve(__dirname, "ssr.tsx"),
    target: "node22",
    outDir: path.resolve(__dirname, "dist"),
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    rollupOptions: { output: { inlineDynamicImports: true, manualChunks: undefined } },
  },
});
