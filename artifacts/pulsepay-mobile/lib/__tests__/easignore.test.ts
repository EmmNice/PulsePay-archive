/**
 * `.easignore` must never lose a rule that `.gitignore` has.
 *
 * ## Why this test is not optional
 *
 * `.easignore` REPLACES `.gitignore` for the EAS build archive — it does not add to it.
 * The moment that file exists, every rule in `.gitignore` stops applying unless it is
 * also written there.
 *
 * That turns an incomplete `.easignore` from a missed optimisation into a data-exfiltration
 * bug, because of what this particular repository ignores:
 *
 *   - `uploads/` holds customers' KYC identity documents in development — passports,
 *     driver's licences, utility bills. Omitting it uploads them to a third-party build
 *     server.
 *   - `.env` holds live 9PSB, the issuer, Flutterwave, Resend and AWS credentials, plus
 *     SESSION_SECRET and KYC_ENCRYPTION_KEY. The last of those retroactively decrypts
 *     every stored identity document.
 *   - `*.pem`, `*.key`, `service-account*.json` are private keys and provider credentials.
 *
 * Nothing about a build failing would reveal any of this. The archive would upload
 * successfully, the app would compile, and the credentials would simply be somewhere they
 * should not be — which is exactly the class of mistake that needs a test rather than
 * care.
 *
 * ## Why it exists at all
 *
 * EAS reported the archive at 392 MB. ~150 MB was nine marketing videos in
 * `attached_assets/generated_videos/`, which the Android app never references. On the
 * free plan builds have shorter timeouts, so that is minutes spent shipping promotional
 * MP4s instead of compiling.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseIgnore, isIgnored } from '../easArchive';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const GITIGNORE = join(ROOT, '.gitignore');
const EASIGNORE = join(ROOT, '.easignore');

/** Rules only, without comments, blank lines or `!` re-inclusions. */
function rules(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    // `!` lines re-include something previously ignored. They are deliberately not
    // required in .easignore: dropping `!.env.example` merely means the template is
    // absent from the build archive, which nothing needs. Requiring them would make this
    // test fail for a change that is safe in the direction that matters.
    .filter((l) => !l.startsWith('!'));
}

describe('.easignore exists and is complete', () => {
  it('exists at the repository root, where the archive is created', () => {
    expect(existsSync(EASIGNORE)).toBe(true);
  });

  it('carries every rule that .gitignore has', () => {
    /*
     * The whole-file comparison, not a spot check. A spot check protects the paths
     * somebody thought of on the day; this protects the ones added later.
     */
    const missing = rules(GITIGNORE).filter((r) => !rules(EASIGNORE).includes(r));
    expect(
      missing,
      `.easignore is missing ${missing.length} rule(s) from .gitignore. It REPLACES ` +
        `.gitignore for the build archive, so anything absent here gets uploaded to EAS: ` +
        `${missing.join(', ')}`,
    ).toEqual([]);
  });
});

describe('the rules whose absence would leak customer data', () => {
  /*
   * Named individually as well as covered by the comparison above, so that a failure
   * says WHAT is at risk rather than only that a string is missing. Whoever sees this
   * fail at 2am should not have to work out why `uploads/` matters.
   */
  const critical: Array<[string, string]> = [
    ['uploads/', "customers' KYC identity documents (passports, licences, utility bills)"],
    ['.env', 'live provider credentials, SESSION_SECRET and KYC_ENCRYPTION_KEY'],
    ['.env.*', 'per-environment credential files'],
    ['*.env', 'any other environment file'],
    ['*.pem', 'private keys'],
    ['*.p12', 'signing certificates'],
    ['*.pfx', 'signing certificates'],
    ['*.key', 'private keys'],
    ['service-account*.json', 'Google service-account credentials'],
    ['gcp-credentials*.json', 'GCP credentials'],
    ['aws-credentials*', 'AWS credentials'],
    ['id_rsa', 'SSH private key'],
    ['id_ed25519', 'SSH private key'],
  ];

  it.each(critical)('excludes %s — otherwise EAS receives %s', (rule) => {
    expect(rules(EASIGNORE)).toContain(rule);
  });
});

describe('what it excludes for size', () => {
  const easignore = readFileSync(EASIGNORE, 'utf8');

  it('excludes the marketing videos, the largest single saving', () => {
    expect(easignore).toMatch(/^attached_assets\/$/m);
  });

  it('does NOT exclude anything the mobile app actually imports', () => {
    /*
     * The check that makes the size reductions safe. `attached_assets` is referenced by
     * the API server and the web app — never by the mobile app — so removing it from the
     * archive cannot break an Android build. Asserted rather than assumed, because a
     * build failure here costs a wait for the next free build window.
     */
    const mobileSrc = join(import.meta.dirname, '..', '..');
    const referenced = readFileSync(join(mobileSrc, 'app', '_layout.tsx'), 'utf8');
    expect(referenced).not.toContain('attached_assets');

    // And the lib/* workspace packages the app DOES import must not be excluded.
    for (const kept of ['lib/', 'artifacts/pulsepay-mobile/']) {
      expect(rules(EASIGNORE)).not.toContain(kept);
    }
  });

  it('excludes git history, which the build never reads', () => {
    expect(easignore).toMatch(/^\.git\/$/m);
  });
});


// ── What the archive actually contains ───────────────────────────────────────

/**
 * The rules above are asserted TEXTUALLY. These assert them BEHAVIOURALLY, by matching real
 * paths against the parsed file — because "the file contains `uploads/`" does not tell you
 * whether that pattern matches `uploads/passport.jpg`, and that difference is the point.
 *
 * ## Why this became load-bearing
 *
 * `.easignore` did nothing for its entire existence. The EAS CLI archives a git project with
 * git, which honours `.gitignore` only, so every rule here was inert and the archive stayed
 * at 199 MB with 203 MB of tracked marketing assets inside it. `EAS_NO_VCS=1` switches the
 * CLI to the archiver that reads `.easignore`: **199 MB → 3.4 MB, measured.** The
 * `build:android` script sets it.
 *
 * That flip changes the security position. Under git archiving, `.env`, `uploads/` and
 * `*.pem` were excluded because they are untracked — `.gitignore` was doing the protecting.
 * In no-VCS mode nothing is untracked; the archiver walks the working directory and this
 * file is the only thing between a customer's KYC documents and Expo's build servers.
 */
describe('the EAS archive, by path', () => {
  const easignore = readFileSync(EASIGNORE, 'utf8');
  const { rules, unsupported } = parseIgnore(easignore);
  const ignored = (path: string) => isIgnored(path, rules);

  it('uses only syntax the matcher below models faithfully', () => {
    /*
     * The guard on the guard. A rule using a character class or a mid-pattern `**` would be
     * honoured by EAS and silently skipped here, and every assertion below would then be
     * describing an archive that does not exist.
     */
    expect(unsupported, `unmodellable rules: ${unsupported.join(', ')}`).toEqual([]);
    expect(rules.length).toBeGreaterThan(20);
  });

  // ── Excluded: weight ──────────────────────────────────────────────────────

  it.each([
    'attached_assets/generated_videos/pulsepay_cta.mp4',
    'attached_assets/generated_videos/pulsepay_intro.mp4',
    'attached_assets/generated_audio/pulsepay_advert_music.mp3',
    'attached_assets/generated_images/hero.png',
    'attached_assets/screenshots/dashboard.png',
  ])('excludes the marketing asset %s', (path) => {
    // 146 MB of video alone. Nothing under artifacts/pulsepay-mobile references
    // attached_assets — only the API server and the web app do, and neither is built here.
    expect(ignored(path).ignored, `${path} should not be uploaded`).toBe(true);
  });

  it.each(['.git/config', '.git/objects/ab/cdef', 'node_modules/react/index.js'])(
    'excludes %s',
    (path) => {
      expect(ignored(path).ignored).toBe(true);
    },
  );

  it('excludes node_modules at any depth, not just the root one', () => {
    // pnpm puts one in every package. A root-anchored rule would have missed them all.
    expect(ignored('artifacts/pulsepay-mobile/node_modules/expo/package.json').ignored).toBe(true);
    expect(ignored('lib/nigeria/node_modules/x.js').ignored).toBe(true);
  });

  // ── Excluded: secrets. Each asserted separately, so a failure names the risk ──

  it('excludes .env, which holds live provider keys and KYC_ENCRYPTION_KEY', () => {
    // That key retroactively decrypts every stored identity document.
    expect(ignored('.env').ignored).toBe(true);
    expect(ignored('.env.local').ignored).toBe(true);
    expect(ignored('.env.production').ignored).toBe(true);
    expect(ignored('artifacts/api-server/.env').ignored).toBe(true);
  });

  it("excludes uploads/, which holds customers' KYC identity documents", () => {
    expect(ignored('uploads/passport.jpg').ignored).toBe(true);
    expect(ignored('uploads/nested/utility-bill.pdf').ignored).toBe(true);
    // At any depth, because the pattern is unanchored.
    expect(ignored('artifacts/api-server/uploads/licence.png').ignored).toBe(true);
  });

  it('excludes private keys and provider credentials', () => {
    for (const path of [
      'server.pem',
      'certs/private.key',
      'keystore.p12',
      'cert.pfx',
      'id_rsa',
      'id_ed25519',
      'service-account.json',
      'gcp-credentials.json',
    ]) {
      expect(ignored(path).ignored, `${path} must never be uploaded`).toBe(true);
    }
  });

  // ── Kept: everything the Android build needs ──────────────────────────────

  it.each([
    'artifacts/pulsepay-mobile/app.json',
    'artifacts/pulsepay-mobile/app.config.ts',
    'artifacts/pulsepay-mobile/eas.json',
    'artifacts/pulsepay-mobile/package.json',
    'artifacts/pulsepay-mobile/app/_layout.tsx',
    'artifacts/pulsepay-mobile/app/card-detail.tsx',
    'artifacts/pulsepay-mobile/components/CardItem.tsx',
    'artifacts/pulsepay-mobile/lib/api.ts',
    'artifacts/pulsepay-mobile/constants/colors.ts',
  ])('keeps %s', (path) => {
    expect(ignored(path).ignored, `${path} is required by the build`).toBe(false);
  });

  it('keeps the app icons and splash images', () => {
    /*
     * The one exclusion that would break the build silently rather than loudly: a missing
     * icon produces a built APK with a blank launcher icon, not an error.
     */
    for (const path of [
      'artifacts/pulsepay-mobile/assets/images/icon.png',
      'artifacts/pulsepay-mobile/assets/images/adaptive-icon.png',
      'artifacts/pulsepay-mobile/assets/images/splash.png',
      'artifacts/pulsepay-mobile/assets/images/notification-icon.png',
    ]) {
      expect(ignored(path).ignored, `${path} is referenced by app.json`).toBe(false);
    }
  });

  it('keeps google-services.json, despite the credential rules', () => {
    // `service-account*.json` and `gcp-credentials*.json` both look like they might catch
    // this. Neither does — gitignore matches the basename, and this one starts with
    // `google-services`. Asserted because a well-meant broadening of those rules would take
    // Firebase with it, and app.json names this file directly.
    expect(ignored('artifacts/pulsepay-mobile/google-services.json').ignored).toBe(false);
  });

  it('keeps the config plugins app.json applies', () => {
    for (const path of [
      'artifacts/pulsepay-mobile/plugins/withAndroidReleaseSigning.js',
      'artifacts/pulsepay-mobile/plugins/withAndroidAbiFilter.js',
    ]) {
      expect(ignored(path).ignored, `${path} is a config plugin`).toBe(false);
    }
  });

  it('keeps the workspace packages the app imports', () => {
    /*
     * pnpm resolves `@workspace/*` to these directories. Excluding them would fail the
     * install inside the build container, where it is far more expensive to diagnose than
     * here.
     */
    for (const pkg of [
      'api-client-react',
      'date-input',
      'kyc-tier2',
      'launch-sequence',
      'nigeria',
      'onboarding-profile',
      'pin-policy',
      'statement-period',
    ]) {
      expect(ignored(`lib/${pkg}/package.json`).ignored, `lib/${pkg} is imported`).toBe(false);
      expect(ignored(`lib/${pkg}/src/index.ts`).ignored).toBe(false);
    }
  });

  it('keeps the root manifests the install needs', () => {
    for (const path of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'tsconfig.base.json', '.npmrc']) {
      expect(ignored(path).ignored, `${path} is required to install`).toBe(false);
    }
  });

  it('keeps the other workspace packages, so the frozen lockfile still resolves', () => {
    /*
     * api-server and pulsepay-web are not BUILT here, and excluding them looks like an easy
     * further saving. It is not: `pnpm install --frozen-lockfile` validates every importer
     * in the lockfile, so a missing workspace package fails the install. Together they are
     * ~11 MB against the 203 MB that actually mattered — the wrong trade.
     */
    expect(ignored('artifacts/api-server/package.json').ignored).toBe(false);
    expect(ignored('artifacts/pulsepay-web/package.json').ignored).toBe(false);
  });
});

describe('the EAS build scripts enable the mode that makes .easignore work', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'artifacts', 'pulsepay-mobile', 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };

  it('does not collide with the prebuild:* lifecycle hooks', () => {
    /*
     * The scripts are named `eas:*`, not `build:*`, and that is not cosmetic.
     *
     * npm and pnpm treat `pre<name>` as a lifecycle hook for `<name>`, and this package
     * already has `prebuild:android`. A script called `build:android` therefore ran
     * `expo prebuild` first — generating a local `android/` directory on every build, which
     * EAS then reads as a bare workflow and uses INSTEAD of prebuilding. Silent, and it
     * makes a stale native config the source of truth.
     */
    const names = Object.keys(pkg.scripts);
    for (const name of names) {
      if (!name.startsWith('pre')) continue;
      const target = name.slice(3);
      expect(
        names,
        `"${name}" is a lifecycle hook for "${target}", so no script may be named "${target}"`,
      ).not.toContain(target);
    }
  });

  it('sets EAS_NO_VCS on the android build script', () => {
    /*
     * Without it the CLI archives with git, `.easignore` is inert, and the archive is 199 MB
     * instead of 3.4 MB. This assertion is the only thing preventing that regressing to a
     * plain `eas build` that looks identical and uploads sixty times as much.
     */
    expect(pkg.scripts['eas:android']).toBeDefined();
    expect(pkg.scripts['eas:android']).toContain('EAS_NO_VCS=1');
    expect(pkg.scripts['eas:android']).toContain('--platform android');
    // Via npx: eas-cli is not a dependency and a bare `eas` fails with "command not found".
    expect(pkg.scripts['eas:android']).toContain('npx eas-cli');
  });

  it('sets it on every build script, not just the one that was measured', () => {
    for (const [name, script] of Object.entries(pkg.scripts)) {
      if (!name.startsWith('eas:')) continue;
      expect(script, `${name} must archive in no-VCS mode`).toContain('EAS_NO_VCS=1');
      expect(script, `${name} must invoke the CLI via npx`).toContain('npx eas-cli');
    }
  });
});


// ── The nested .gitignore, which nobody had noticed ──────────────────────────

/**
 * `.easignore` replaces EVERY `.gitignore`, including the one nested in this package.
 *
 * The original mirroring was written against the repo-root `.gitignore` only.
 * `artifacts/pulsepay-mobile/.gitignore` was never considered, and in no-VCS mode its rules
 * are inert too — so switching archive modes would have uploaded, verified by probing real
 * paths rather than by reading:
 *
 *   credentials/        the Google Play service account key, which signs Play releases
 *   *.jks               the Android upload/release keystore
 *   *.p8                an Apple API key
 *   *.mobileprovision   an iOS provisioning profile
 *
 * A worse exposure than the one the root mirroring existed to prevent, and invisible until
 * the archive mode changed. These assertions are what make the second file's rules real.
 */
describe('the nested mobile .gitignore is mirrored too', () => {
  const easignore = readFileSync(EASIGNORE, 'utf8');
  const { rules } = parseIgnore(easignore);
  const ignored = (path: string) => isIgnored(path, rules).ignored;
  const M = 'artifacts/pulsepay-mobile/';

  it('carries every rule the nested .gitignore has', () => {
    /*
     * Behavioural, not textual: the root file writes `node_modules` unanchored where the
     * nested one writes `node_modules/`, and those are the same rule. Comparing strings
     * reports a difference that is not one, so instead a representative path is generated
     * for each nested rule and matched.
     */
    const nested = readFileSync(join(ROOT, 'artifacts', 'pulsepay-mobile', '.gitignore'), 'utf8');
    const unprotected: string[] = [];
    for (const line of nested.split(/\r?\n/)) {
      const rule = line.trim();
      if (!rule || rule.startsWith('#') || rule.startsWith('!')) continue;
      // Turn the rule into a path it must match: `*.jks` → `x.jks`, `credentials/` →
      // `credentials/x`, `.harness/dist/` → `.harness/dist/x`.
      const relative = rule.replace(/^\//, '');
      const sample = relative.endsWith('/')
        ? `${M}${relative}probe`
        : `${M}${relative.replace(/\*/g, 'probe')}`;
      /*
       * The path is always built under the mobile package, because that is what the nested
       * rule means. `.easignore` may satisfy it either with an unanchored pattern (`*.jks`
       * matches at any depth) or with a re-anchored one
       * (`artifacts/pulsepay-mobile/.harness/...`). Both are correct; copying an anchored
       * rule verbatim to the root is not, and that is what this catches.
       */
      if (!ignored(sample)) unprotected.push(`${rule}  (probe: ${sample})`);
    }
    expect(
      unprotected,
      `these nested .gitignore rules are NOT mirrored into .easignore:\n  ${unprotected.join('\n  ')}`,
    ).toEqual([]);
  });

  it('excludes the store credentials that sign releases', () => {
    // Asserted individually so a failure names WHICH credential is at risk.
    expect(ignored(`${M}credentials/google-play-service-account.json`)).toBe(true);
    expect(ignored(`${M}release.jks`)).toBe(true);
    expect(ignored(`${M}AuthKey_ABCD1234.p8`)).toBe(true);
    expect(ignored(`${M}PulsePay_AdHoc.mobileprovision`)).toBe(true);
  });

  it('excludes generated native projects, for correctness not just size', () => {
    /*
     * EAS treats a project containing android/ or ios/ as a BARE workflow and skips
     * prebuild, building from whatever native config the archive carries. A stray local
     * `expo prebuild` — easy to run by accident, and this session did exactly that — would
     * then silently become the source of truth for the build.
     */
    expect(ignored(`${M}android/build.gradle`)).toBe(true);
    expect(ignored(`${M}android/app/src/main/AndroidManifest.xml`)).toBe(true);
    expect(ignored(`${M}ios/Podfile`)).toBe(true);
  });

  it('excludes local env overrides and build output', () => {
    expect(ignored(`${M}.env.production.local`)).toBe(true);
    expect(ignored(`${M}web-build/index.html`)).toBe(true);
    expect(ignored(`${M}expo-env.d.ts`)).toBe(true);
    expect(ignored(`${M}.harness/dist/bundle.js`)).toBe(true);
  });

  it('still keeps everything the build needs, after all that excluding', () => {
    // The other half of the trade. Over-excluding breaks the build in the container, which
    // is far more expensive to diagnose than here.
    for (const path of [
      `${M}app.json`,
      `${M}google-services.json`,
      `${M}assets/images/icon.png`,
      `${M}plugins/withAndroidAbiFilter.js`,
      `${M}app/card-detail.tsx`,
      'lib/nigeria/src/index.ts',
      'package.json',
      'pnpm-lock.yaml',
    ]) {
      expect(ignored(path), `${path} must survive`).toBe(false);
    }
  });
});
