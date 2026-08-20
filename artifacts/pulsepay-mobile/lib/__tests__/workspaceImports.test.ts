/**
 * Shared packages have to be importable by METRO, not just by tsc and Vite.
 *
 * ## The failure this prevents
 *
 * `lib/nigeria/src/index.ts` imported `"./lga-data.js"` — a `.js` specifier pointing at a
 * `.ts` file. tsc accepts it (`moduleResolution: "bundler"`), Vite resolves it, every
 * test passed, and the web app built. Metro does not do that mapping, so the moment the
 * mobile airtime screen imported the package the React Native bundle failed:
 *
 *     Unable to resolve module ./lga-data.js from lib/nigeria/src/index.ts
 *
 * The package had been web- and server-only, so the specifier sat there harmlessly for
 * as long as nothing on the phone imported it. The way it surfaced was an EAS build
 * erroring in the "Bundle JavaScript" phase — no line number, no file, fifteen minutes
 * after the commit that caused it, and only visible to whoever went looking in the build
 * logs. Three green typechecks and 1,200 passing tests said nothing at all.
 *
 * So this test walks the shared packages the way Metro would and fails on the spot.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';

const LIB = resolve(__dirname, '..', '..', '..', '..', 'lib');

function packages(): string[] {
  return readdirSync(LIB, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(LIB, e.name))
    .filter((dir) => existsSync(join(dir, 'src')));
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') continue;
      sourceFiles(full, out);
      continue;
    }
    if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Every relative import/export specifier in a file. */
function relativeSpecifiers(source: string): string[] {
  const found: string[] = [];
  const pattern = /(?:from|import)\s*\(?\s*['"](\.[^'"]*)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) found.push(match[1]!);
  return found;
}

describe('shared packages resolve the way Metro resolves', () => {
  const pkgs = packages();

  it('found the shared packages (an empty sweep would pass forever)', () => {
    expect(pkgs.length).toBeGreaterThan(3);
  });

  it('never points a relative import at a .js file that is really .ts', () => {
    const offenders: string[] = [];
    for (const pkg of pkgs) {
      for (const file of sourceFiles(join(pkg, 'src'))) {
        const source = readFileSync(file, 'utf8');
        for (const spec of relativeSpecifiers(source)) {
          if (!spec.endsWith('.js')) continue;
          // A real, emitted .js sibling is fine. A .ts one is the trap.
          const asJs = resolve(dirname(file), spec);
          const asTs = asJs.replace(/\.js$/, '.ts');
          if (!existsSync(asJs) && existsSync(asTs)) {
            offenders.push(`${file.slice(file.indexOf('lib/'))} → ${spec}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('resolves every relative specifier to a file that exists', () => {
    // Catches the general case: a rename that left a dangling import which tsc happened
    // to tolerate through a path alias.
    const offenders: string[] = [];
    const candidates = (base: string) => [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.json`,
      join(base, 'index.ts'),
      join(base, 'index.tsx'),
      join(base, 'index.js'),
    ];
    for (const pkg of pkgs) {
      for (const file of sourceFiles(join(pkg, 'src'))) {
        for (const spec of relativeSpecifiers(readFileSync(file, 'utf8'))) {
          const base = resolve(dirname(file), spec);
          const bare = base.replace(/\.js$/, '');
          const ok = candidates(base).some(existsSync) || candidates(bare).some(existsSync);
          if (!ok) offenders.push(`${file.slice(file.indexOf('lib/'))} → ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('the package the airtime screen depends on', () => {
  it('is a declared dependency, not an accidental hoist', () => {
    // pnpm does not hoist workspace packages, so an undeclared import resolves in the
    // repo and fails on a clean install — and on EAS, which installs from the lockfile.
    const pkg = JSON.parse(
      readFileSync(resolve(__dirname, '..', '..', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    expect(pkg.dependencies?.['@workspace/nigeria']).toBe('workspace:*');
  });

  it('is recorded in the lockfile for this package', () => {
    /*
     * The first rebuild after adding the dependency errored in 80 seconds because
     * package.json required @workspace/nigeria and the lockfile did not have it, so
     * `pnpm install --frozen-lockfile` refused.
     */
    const lock = readFileSync(resolve(LIB, '..', 'pnpm-lock.yaml'), 'utf8');
    const mobileSection = lock.slice(
      lock.indexOf('  artifacts/pulsepay-mobile:'),
      lock.indexOf('  artifacts/pulsepay-web:'),
    );
    expect(mobileSection).toContain('@workspace/nigeria');
  });
});
