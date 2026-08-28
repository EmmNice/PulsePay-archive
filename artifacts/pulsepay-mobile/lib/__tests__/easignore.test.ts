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
 *   - `.env` holds live 9PSB, Allawee, Flutterwave, Resend and AWS credentials, plus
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
