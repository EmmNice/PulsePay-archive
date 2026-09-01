import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Nothing rendered above `ThemeProvider` may read theme context.
 *
 * ## The bug this exists because of
 *
 * `DeviceIntegrityGate` is the outermost component in `app/_layout.tsx`, and its first line
 * called `useColors()`. `useColors` reads `ThemeContext` via `useThemePreference()`, which
 * throws when the provider is absent — so the app threw on its very first render, above the
 * ErrorBoundary, with nothing left to catch it. Every launch on every device ended in
 * "PulsePay keeps stopping".
 *
 * `ErrorBoundary` sits above the provider too, and its fallback called `useColors()` as
 * well: the screen whose only job is to display a crash crashed while rendering it. That is
 * why there was never an error message to go on — just a process that died.
 *
 * Neither typecheck nor any existing test could see it. The types are fine; the violation is
 * a relationship between a component's position in a tree and a hook it calls, and this app
 * has no component tests because React Native's Flow-typed source defeats the test
 * transform. So this test reads the tree from the source instead.
 *
 * ## What it does
 *
 * Finds the components rendered above `<ThemeProvider>` in the root layout, walks their
 * local (`@/`) imports transitively, and fails if anything reachable calls `useColors(` or
 * `useThemePreference(`. Import-following matters: the ErrorBoundary case was two hops away.
 */

const MOBILE = join(__dirname, '..', '..');

const read = (rel: string) => readFileSync(join(MOBILE, rel), 'utf8');

/** Strip comments so prose about the bug does not read as a violation. */
function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** Resolve a `@/x/y` import to a real file path, or null for a package import. */
function resolveLocal(spec: string): string | null {
  if (!spec.startsWith('@/')) return null;
  const base = spec.slice(2);
  for (const ext of ['.tsx', '.ts', '/index.tsx', '/index.ts']) {
    if (existsSync(join(MOBILE, base + ext))) return base + ext;
  }
  return null;
}

function localImports(src: string): string[] {
  const out: string[] = [];
  const re = /from\s+['"](@\/[^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const resolved = resolveLocal(m[1]);
    if (resolved) out.push(resolved);
  }
  return out;
}

const layout = read('app/_layout.tsx');

/**
 * Component names appearing between the outermost element of `RootLayout`'s tree and
 * `<ThemeProvider>`.
 *
 * Anchored on the START OF THE TREE, not on a named component. It used to start at
 * `<DeviceIntegrityGate>`, which quietly made the assertion conditional on that component
 * being outermost — so when the ErrorBoundary was moved ABOVE the gate (deliberately: the
 * gate is the one place the app calls third-party native modules before any React error
 * handling exists) the boundary fell outside the slice and stopped being checked, which is
 * the opposite of what this file is for.
 *
 * `RootLayout` is located by name first because `RootLayoutNav` above it also has a
 * `return (`.
 */
const abovePr0vider = (() => {
  const fn = layout.indexOf('export default function RootLayout');
  expect(fn, 'RootLayout not found in the root layout').toBeGreaterThan(-1);
  const start = layout.indexOf('return (', fn);
  const end = layout.indexOf('<ThemeProvider>', start);
  expect(start, 'RootLayout has no return (').toBeGreaterThan(-1);
  expect(end, 'ThemeProvider not found below RootLayout').toBeGreaterThan(-1);
  return [...new Set(Array.from(layout.slice(start, end).matchAll(/<([A-Z]\w+)/g), (m) => m[1]))];
})();

/** Index of a component's opening tag inside `RootLayout`'s tree. */
const at = (component: string) => {
  const fn = layout.indexOf('export default function RootLayout');
  const i = layout.indexOf(`<${component}`, fn);
  expect(i, `${component} not found in RootLayout`).toBeGreaterThan(-1);
  return i;
};

/** Every local file reachable from a component, including itself. */
function reachableFrom(component: string): string[] {
  const entry = resolveLocal(`@/components/${component}`);
  if (!entry) return [];
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (seen.has(next)) continue;
    seen.add(next);
    for (const dep of localImports(read(next))) if (!seen.has(dep)) queue.push(dep);
  }
  return [...seen];
}

describe('the root layout tree', () => {
  it('renders the integrity gate above ThemeProvider, as intended', () => {
    // Not an accident to be corrected: the gate installs certificate pinning before
    // ThemeProvider's mount reads stored preferences. The fix for the crash was to make the
    // gate provider-independent, NOT to reorder this.
    expect(abovePr0vider).toContain('DeviceIntegrityGate');
    expect(abovePr0vider).toContain('ErrorBoundary');
  });

  it('wraps the integrity gate IN the error boundary, not the other way round', () => {
    /*
     * The gate is the most dangerous component in this tree: it is the only place the app
     * calls into third-party native modules — certificate pinning and root detection —
     * during launch. While it sat above the boundary, a throw in it or in anything it
     * imported was uncatchable, and the app died with no screen and no report. That is
     * exactly what happened when it read `useColors()` (see this file's header).
     *
     * Making the gate provider-independent fixed that instance. This ordering is what makes
     * the next one survivable.
     */
    expect(at('ErrorBoundary')).toBeLessThan(at('DeviceIntegrityGate'));
  });

  it('still runs the gate before anything that touches the network or storage', () => {
    /*
     * The guarantee the gate actually needs, stated directly rather than as "it is
     * outermost". A request sent before pinning is installed goes out unpinned, and a
     * Keystore read before the root check happens under a false assumption that the OS
     * sandbox is intact. These four are the components that do one or the other on mount.
     *
     * `SafeAreaProvider` is deliberately NOT in this list — it measures window insets and
     * does neither, which is why the error boundary (whose fallback needs its insets) may
     * sit between it and the gate.
     */
    for (const consumer of [
      'QueryClientProvider',
      'ThemeProvider',
      'AuthProvider',
      'AppLockGate',
    ]) {
      expect(
        at('DeviceIntegrityGate'),
        `${consumer} must mount below DeviceIntegrityGate`,
      ).toBeLessThan(at(consumer));
    }
  });

  for (const component of ['DeviceIntegrityGate', 'ErrorBoundary']) {
    it(`${component} and everything it imports avoid theme context`, () => {
      const files = reachableFrom(component);
      expect(files.length, `${component} could not be resolved`).toBeGreaterThan(0);

      const offenders = files.filter((f) => {
        const src = codeOnly(read(f));
        return /\buseColors\s*\(/.test(src) || /\buseThemePreference\s*\(/.test(src);
      });

      expect(
        offenders,
        `${component} reaches theme context via: ${offenders.join(', ')}. ` +
          'Above ThemeProvider this throws on first render and kills the app at launch. ' +
          'Use useSystemColors() instead.',
      ).toEqual([]);
    });
  }

  it('the provider-free hook really is provider-free', () => {
    const src = codeOnly(read('hooks/useSystemColors.ts'));
    expect(src).toContain('useColorScheme');
    expect(src).not.toMatch(/useThemePreference|ThemeContext/);
  });

  it('useThemePreference still throws when its provider is missing', () => {
    /*
     * The throw is correct and stays. A component silently rendering the wrong palette is
     * worse than one that fails loudly — the fix was to stop calling it from above the
     * provider, not to soften it into a default.
     */
    const src = codeOnly(read('context/ThemeContext.tsx'));
    expect(src).toContain('must be used within a ThemeProvider');
  });

  it('catches the regression if someone reintroduces it', () => {
    // Guards the guard: if the import walk silently resolved nothing, every assertion above
    // would pass vacuously.
    const files = reachableFrom('ErrorBoundary');
    expect(files).toContain('components/ErrorBoundary.tsx');
    expect(files).toContain('components/ErrorFallback.tsx');
    expect(files.length).toBeGreaterThan(2);
  });
});
