import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const MOBILE = join(__dirname, '..', '..');

const read = (rel: string) => readFileSync(join(MOBILE, rel), 'utf8');

function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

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

const abovePr0vider = (() => {
  const fn = layout.indexOf('export default function RootLayout');
  expect(fn, 'RootLayout not found in the root layout').toBeGreaterThan(-1);
  const start = layout.indexOf('return (', fn);
  const end = layout.indexOf('<ThemeProvider>', start);
  expect(start, 'RootLayout has no return (').toBeGreaterThan(-1);
  expect(end, 'ThemeProvider not found below RootLayout').toBeGreaterThan(-1);
  return [...new Set(Array.from(layout.slice(start, end).matchAll(/<([A-Z]\w+)/g), (m) => m[1]))];
})();

const at = (component: string) => {
  const fn = layout.indexOf('export default function RootLayout');
  const i = layout.indexOf(`<${component}`, fn);
  expect(i, `${component} not found in RootLayout`).toBeGreaterThan(-1);
  return i;
};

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
    expect(abovePr0vider).toContain('DeviceIntegrityGate');
    expect(abovePr0vider).toContain('ErrorBoundary');
  });

  it('wraps the integrity gate IN the error boundary, not the other way round', () => {
    expect(at('ErrorBoundary')).toBeLessThan(at('DeviceIntegrityGate'));
  });

  it('still runs the gate before anything that touches the network or storage', () => {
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
    const src = codeOnly(read('context/ThemeContext.tsx'));
    expect(src).toContain('must be used within a ThemeProvider');
  });

  it('catches the regression if someone reintroduces it', () => {
    const files = reachableFrom('ErrorBoundary');
    expect(files).toContain('components/ErrorBoundary.tsx');
    expect(files).toContain('components/ErrorFallback.tsx');
    expect(files.length).toBeGreaterThan(2);
  });
});
