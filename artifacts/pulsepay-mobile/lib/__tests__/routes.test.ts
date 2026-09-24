import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const APP_DIR = join(__dirname, '..', '..', 'app');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const files = walk(APP_DIR).filter((f) => f.endsWith('.tsx'));

function buildRouteSet(): Set<string> {
  const routes = new Set<string>();

  for (const file of files) {
    const rel = relative(APP_DIR, file).replace(/\\/g, '/');
    if (rel.endsWith('_layout.tsx')) continue;

    let route = '/' + rel.replace(/\.tsx$/, '');
    route = route.replace(/\/index$/, '') || '/';

    routes.add(route);

    const withoutGroups = route.replace(/\/\([^)]+\)/g, '') || '/';
    routes.add(withoutGroups);
  }

  return routes;
}

const ROUTES = buildRouteSet();

function collectTargets(): { file: string; target: string }[] {
  const found: { file: string; target: string }[] = [];

  for (const file of files) {
    const source = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    const rel = relative(APP_DIR, file);

    for (const m of source.matchAll(
      /router\.(?:push|replace|navigate)\(\s*['"`](\/[^'"`]*)['"`]/g,
    )) {
      found.push({ file: rel, target: m[1] });
    }

    for (const m of source.matchAll(
      /router\.(?:push|replace|navigate)\(\s*\{[^}]*?pathname:\s*['"`](\/[^'"`]*)['"`]/gs,
    )) {
      found.push({ file: rel, target: m[1] });
    }
  }

  return found;
}

describe('navigation targets', () => {
  const targets = collectTargets();

  it('finds navigation calls to check', () => {
    expect(targets.length).toBeGreaterThan(10);
  });

  it('every router target resolves to a real route', () => {
    const broken = targets.filter(({ target }) => {
      if (target.includes('${') || target.includes('[')) return false;
      const normalised = target.replace(/\?.*$/, '').replace(/\/$/, '') || '/';
      return !ROUTES.has(normalised);
    });

    expect(
      broken,
      `Navigation targets with no matching file route:\n${broken
        .map((b) => `  ${b.file} -> ${b.target}`)
        .join('\n')}\n\nKnown routes:\n${[...ROUTES].sort().map((r) => `  ${r}`).join('\n')}`,
    ).toEqual([]);
  });
});

describe('route inventory', () => {
  it('includes the onboarding and KYC flows', () => {
    for (const route of [
      '/kyc',
      '/kyc/bvn',
      '/kyc/identity',
      '/kyc/address',
      '/onboarding/profile',
      '/onboarding/account',
      '/(auth)/otp',
      '/(auth)/pin-setup',
    ]) {
      expect(ROUTES.has(route), `missing route ${route}`).toBe(true);
    }
  });
});
