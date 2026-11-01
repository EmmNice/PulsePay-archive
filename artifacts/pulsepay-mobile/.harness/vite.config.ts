import { defineConfig, transformWithEsbuild as esbuildTransform, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const MOBILE = path.resolve(__dirname, "..");

/**
 * Development harness that renders mobile components in a browser via react-native-web.
 *
 * It checks layout and composition only. react-native-web compiles StyleSheet to CSS, not Yoga,
 * so shadows, `aspectRatio` rounding and font metrics can differ from a device; it is not a device test.
 * It lives in the mobile package because pnpm isolates `node_modules` per package. Gitignored.
 */
/**
 * Transform JSX inside `.js` files in node_modules (for example `expo-linear-gradient`).
 *
 * `optimizeDeps.esbuildOptions` only covers pre-bundled dependencies, and these are excluded from
 * pre-bundling so the aliases apply, so without this Rollup fails on the first `<`.
 */
function jsxInNodeModules(): Plugin {
  return {
    name: "harness:jsx-in-node-modules",
    enforce: "pre",
    async transform(code, id) {
      if (!id.includes("node_modules")) return null;
      if (!/\.js($|\?)/.test(id)) return null;
      // Skip files without JSX.
      if (!/<[A-Za-z]/.test(code)) return null;
      // The filename is the second positional argument.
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
   * Metro injects `__DEV__` and Vite does not; Expo packages such as `expo-modules-core` read it at
   * module scope. `false` because the harness checks production layout.
   */
  define: { __DEV__: "false" },
  resolve: {
    alias: [
      // RN primitives resolve to their DOM implementations.
      { find: /^react-native$/, replacement: "react-native-web" },
      /*
       * Pin react-native-svg to its web build. Its `main` imports Flow-typed `react-native`, and
       * `extensions` ordering does not apply to a bare package specifier.
       */
      {
        find: /^react-native-svg$/,
        replacement: require.resolve("react-native-svg/lib/module/ReactNativeSVG.web.js", {
          paths: [MOBILE],
        }),
      },
      /*
       * `@expo/vector-icons` needs `TurboModuleRegistry`, which react-native-web lacks. The shim
       * draws Feather's path data at the same viewBox and stroke width.
       */
      { find: /^@expo\/vector-icons$/, replacement: path.resolve(__dirname, "vector-icons-shim.tsx") },
      /*
       * `expo-router` is CommonJS and throws `exports is not defined` in this ESM bundle, which
       * breaks every scene. The harness mounts no navigator, so an inert shim loses nothing.
       */
      { find: /^expo-router$/, replacement: path.resolve(__dirname, "expo-router-shim.ts") },
      /*
       * `lib/secureStorage` uses expo-secure-store, which needs TurboModuleRegistry; ThemeContext and
       * therefore `useColors` depend on it, so it is replaced with an in-memory Map.
       * Must come before the general `@/` rule: Vite applies aliases in order.
       */
      {
        find: /^@\/lib\/secureStorage$/,
        replacement: path.resolve(__dirname, "secure-storage-shim.ts"),
      },
      /*
       * Pin `useScreenLayout` to Android. Under react-native-web `Platform.OS` is `'web'`, whose
       * branch uses different values (`tabBarClearance` 34 instead of 106 on Android).
       * Must come before the general `@/` rule: Vite applies aliases in order.
       */
      {
        find: /^@\/hooks\/useScreenLayout$/,
        replacement: path.resolve(__dirname, "screen-layout-shim.ts"),
      },
      // The app's own path alias.
      { find: /^@\//, replacement: `${MOBILE}/` },
    ],
    /*
     * `.web.*` first, as Metro does for the web target, so packages pick their react-native-web
     * sibling instead of the Flow-typed native file.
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
   * Bundle every dependency into the SSR output so each goes through `jsxInNodeModules` and the
   * react-native-web alias; node cannot parse the raw JSX in their `.js` files.
   */
  ssr: { noExternal: true },
  optimizeDeps: {
    include: ["react", "react-dom", "react-dom/client", "react-native-web"],
    /*
     * Not pre-bundled: esbuild's pre-bundle pass ignores the aliases above and follows native
     * entry points into Flow-typed `react-native` source.
     */
    exclude: ["react-native-svg", "@expo/vector-icons", "expo-linear-gradient"],
    // Expo packages ship JSX inside .js files.
    esbuildOptions: { loader: { ".js": "jsx" } },
  },
  server: { port: 5199, strictPort: true },
  /*
   * Inline every asset into one self-contained file so the output can be loaded without a server.
   */
  build: {
    // Node-runnable SSR bundle that emits render.html; see ssr.tsx.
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
