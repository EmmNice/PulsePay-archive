import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseIgnore, isIgnored } from '../easArchive';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const GITIGNORE = join(ROOT, '.gitignore');
const EASIGNORE = join(ROOT, '.easignore');

function rules(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .filter((l) => !l.startsWith('!'));
}

describe('.easignore exists and is complete', () => {
  it('exists at the repository root, where the archive is created', () => {
    expect(existsSync(EASIGNORE)).toBe(true);
  });

  it('carries every rule that .gitignore has', () => {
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
    const mobileSrc = join(import.meta.dirname, '..', '..');
    const referenced = readFileSync(join(mobileSrc, 'app', '_layout.tsx'), 'utf8');
    expect(referenced).not.toContain('attached_assets');

    for (const kept of ['lib/', 'artifacts/pulsepay-mobile/']) {
      expect(rules(EASIGNORE)).not.toContain(kept);
    }
  });

  it('excludes git history, which the build never reads', () => {
    expect(easignore).toMatch(/^\.git\/$/m);
  });
});

describe('the EAS archive, by path', () => {
  const easignore = readFileSync(EASIGNORE, 'utf8');
  const { rules, unsupported } = parseIgnore(easignore);
  const ignored = (path: string) => isIgnored(path, rules);

  it('uses only syntax the matcher below models faithfully', () => {
    expect(unsupported, `unmodellable rules: ${unsupported.join(', ')}`).toEqual([]);
    expect(rules.length).toBeGreaterThan(20);
  });

  it.each([
    'attached_assets/generated_videos/pulsepay_cta.mp4',
    'attached_assets/generated_videos/pulsepay_intro.mp4',
    'attached_assets/generated_audio/pulsepay_advert_music.mp3',
    'attached_assets/generated_images/hero.png',
    'attached_assets/screenshots/dashboard.png',
  ])('excludes the marketing asset %s', (path) => {
    expect(ignored(path).ignored, `${path} should not be uploaded`).toBe(true);
  });

  it.each(['.git/config', '.git/objects/ab/cdef', 'node_modules/react/index.js'])(
    'excludes %s',
    (path) => {
      expect(ignored(path).ignored).toBe(true);
    },
  );

  it('excludes node_modules at any depth, not just the root one', () => {
    expect(ignored('artifacts/pulsepay-mobile/node_modules/expo/package.json').ignored).toBe(true);
    expect(ignored('lib/nigeria/node_modules/x.js').ignored).toBe(true);
  });

  it('excludes .env, which holds live provider keys and KYC_ENCRYPTION_KEY', () => {
    expect(ignored('.env').ignored).toBe(true);
    expect(ignored('.env.local').ignored).toBe(true);
    expect(ignored('.env.production').ignored).toBe(true);
    expect(ignored('artifacts/api-server/.env').ignored).toBe(true);
  });

  it("excludes uploads/, which holds customers' KYC identity documents", () => {
    expect(ignored('uploads/passport.jpg').ignored).toBe(true);
    expect(ignored('uploads/nested/utility-bill.pdf').ignored).toBe(true);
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
    expect(ignored('artifacts/api-server/package.json').ignored).toBe(false);
    expect(ignored('artifacts/pulsepay-web/package.json').ignored).toBe(false);
  });
});

describe('the EAS build scripts enable the mode that makes .easignore work', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'artifacts', 'pulsepay-mobile', 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };

  it('does not collide with the prebuild:* lifecycle hooks', () => {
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
    expect(pkg.scripts['eas:android']).toBeDefined();
    expect(pkg.scripts['eas:android']).toContain('EAS_NO_VCS=1');
    expect(pkg.scripts['eas:android']).toContain('--platform android');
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

describe('the nested mobile .gitignore is mirrored too', () => {
  const easignore = readFileSync(EASIGNORE, 'utf8');
  const { rules } = parseIgnore(easignore);
  const ignored = (path: string) => isIgnored(path, rules).ignored;
  const M = 'artifacts/pulsepay-mobile/';

  it('carries every rule the nested .gitignore has', () => {
    const nested = readFileSync(join(ROOT, 'artifacts', 'pulsepay-mobile', '.gitignore'), 'utf8');
    const unprotected: string[] = [];
    for (const line of nested.split(/\r?\n/)) {
      const rule = line.trim();
      if (!rule || rule.startsWith('#') || rule.startsWith('!')) continue;
      const relative = rule.replace(/^\//, '');
      const sample = relative.endsWith('/')
        ? `${M}${relative}probe`
        : `${M}${relative.replace(/\*/g, 'probe')}`;
      if (!ignored(sample)) unprotected.push(`${rule}  (probe: ${sample})`);
    }
    expect(
      unprotected,
      `these nested .gitignore rules are NOT mirrored into .easignore:\n  ${unprotected.join('\n  ')}`,
    ).toEqual([]);
  });

  it('excludes the store credentials that sign releases', () => {
    expect(ignored(`${M}credentials/google-play-service-account.json`)).toBe(true);
    expect(ignored(`${M}release.jks`)).toBe(true);
    expect(ignored(`${M}AuthKey_ABCD1234.p8`)).toBe(true);
    expect(ignored(`${M}PulsePay_AdHoc.mobileprovision`)).toBe(true);
  });

  it('excludes generated native projects, for correctness not just size', () => {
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
