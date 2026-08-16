import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Every navigation target must correspond to a real file route.
 *
 * This exists because navigating to a route that does not exist is a runtime
 * crash that nothing else in the toolchain catches. `tsc` cannot help: Expo
 * Router's generated types are not wired up here, and most call sites pass a
 * string or an object literal, so a typo or a route that was planned but never
 * built typechecks perfectly and then throws the moment a customer taps the
 * button.
 *
 * It is also the class of bug we cannot find any other way, because there is no
 * emulator in this environment — see docs/android-build.md. A physical device
 * would find it by crashing; this finds it in CI.
 *
 * One was caught by hand while writing the money-error handler: a "Contact
 * support" action pointed at `/support`, which has not been built yet.
 */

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

/**
 * The set of routes Expo Router will resolve, derived from the file tree the same
 * way the router does: strip the extension, drop `index`, and treat `(group)`
 * segments as transparent since they do not appear in a path.
 */
function buildRouteSet(): Set<string> {
  const routes = new Set<string>();

  for (const file of files) {
    const rel = relative(APP_DIR, file).replace(/\\/g, '/');
    if (rel.endsWith('_layout.tsx')) continue;

    let route = '/' + rel.replace(/\.tsx$/, '');
    route = route.replace(/\/index$/, '') || '/';

    routes.add(route);

    // A grouped route is addressable with or without the group segment.
    const withoutGroups = route.replace(/\/\([^)]+\)/g, '') || '/';
    routes.add(withoutGroups);
  }

  return routes;
}

const ROUTES = buildRouteSet();

/** Collect every literal navigation target in the app. */
function collectTargets(): { file: string; target: string }[] {
  const found: { file: string; target: string }[] = [];

  for (const file of files) {
    // Strip comments first: a docblock explaining a route we deliberately do NOT
    // navigate to would otherwise be read as a real call site.
    const source = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    const rel = relative(APP_DIR, file);

    // router.push('/x'), router.replace("/x"), router.navigate(`/x`)
    for (const m of source.matchAll(
      /router\.(?:push|replace|navigate)\(\s*['"`](\/[^'"`]*)['"`]/g,
    )) {
      found.push({ file: rel, target: m[1] });
    }

    // router.push({ pathname: '/x', ... })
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
    // A guard on the guard: if the regexes stop matching, the suite would pass
    // vacuously and quietly stop protecting anything.
    expect(targets.length).toBeGreaterThan(10);
  });

  it('every router target resolves to a real route', () => {
    const broken = targets.filter(({ target }) => {
      // Ignore dynamic segments — the literal cannot be checked this way.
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
    // These are the flows a customer cannot transact without, so an accidental
    // deletion or rename should fail loudly rather than silently remove them.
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
