import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(MOBILE, p), 'utf8');
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

describe('the device id survives a reinstall', () => {
  const api = code('lib/api.ts');

  it('derives the id from hardware (restored in v22), not from Math.random alone', () => {
    expect(api).toMatch(/require\('expo-application'\)/);
    expect(api).toMatch(/Application\.getAndroidId/);
    expect(api).toMatch(/getIosIdForVendorAsync/);
    expect(api).toMatch(/deriveHardwareDeviceId/);
    expect(api).toMatch(/@noble\/hashes/);
    expect(api).not.toMatch(/require\('expo-crypto'\)/);
    const contract = code('lib/nativeBinaryContract.ts');
    expect(contract).toMatch(/"expo-application"/);
    expect(contract).toMatch(/SHIPPED_VERSION_CODE = (2[2-9]|[3-9]\d)/);
  });

  it('still falls back to a per-install random id, and still prefers a stored one', () => {
    expect(api).toMatch(/Math\.random\(\)\.toString\(36\)/);
    expect(api).toMatch(/storage\.get\(DEVICE_ID_KEY\)/);
  });

  it('prefers an already-stored id, so existing installs are not all reset at once', () => {
    const fn = api.slice(
      api.indexOf('export async function getOrCreateDeviceId'),
      api.indexOf('export', api.indexOf('export async function getOrCreateDeviceId') + 10),
    );
    const storedAt = fn.indexOf('storage.get(DEVICE_ID_KEY)');
    const mintedAt = fn.indexOf('Math.random()');
    expect(storedAt).toBeGreaterThan(-1);
    expect(mintedAt).toBeGreaterThan(storedAt);
    expect(fn).toMatch(/if \(stored\) return stored;/);
  });

  it('the reinstall fix is shipped in v22, not left deferred', () => {
    expect(api).toMatch(/deriveHardwareDeviceId/);
    expect(api).toMatch(/Application\.getAndroidId/);
    const contract = code('lib/nativeBinaryContract.ts');
    expect(contract).toMatch(/"expo-application"/);
    expect(contract).toMatch(/SHIPPED_VERSION_CODE = (2[2-9]|[3-9]\d)/);
  });

  it('never lets an empty or constant id merge unrelated customers', () => {
    expect(api).toMatch(/Math\.random\(\)\.toString\(36\)/);
    expect(api).toMatch(/Date\.now\(\)\.toString\(36\)/);
  });
});

describe('an OTA update does not restart the app under the customer', () => {
  const ota = code('hooks/useOtaUpdates.ts');

  it('never restarts on its own — only when the customer asks', () => {
    const runStart = ota.indexOf('const run = async ()');
    const runEnd = ota.indexOf('void run();');
    expect(runStart, 'the launch/foreground path has moved — re-check this assertion').toBeGreaterThan(-1);
    expect(runEnd).toBeGreaterThan(runStart);
    expect(
      ota.slice(runStart, runEnd),
      'the automatic path restarts the app — this is the "it logged me out" regression',
    ).not.toMatch(/reloadAsync/);

    expect((ota.match(/reloadAsync/g) ?? []).length, 'reloadAsync must exist in exactly one place').toBe(1);
    expect(ota, 'the one call must be behind an explicitly-named, customer-invoked function').toMatch(
      /export async function applyPendingUpdate/,
    );
  });

  it('tells the customer a downloaded update is waiting', () => {
    expect(ota).toMatch(/notifyUpdateReady\(\)/);
  });

  it('still downloads, so the update lands on the very next launch', () => {
    expect(ota).toMatch(/fetchUpdateAsync/);
    expect(ota).toMatch(/checkForUpdateAsync/);
  });
});

describe('the Android window is never white', () => {
  const appJson = JSON.parse(read('app.json')).expo;

  it('sets a window background, which is what the white band actually was', () => {
    expect(appJson.backgroundColor).toBeTruthy();
    expect(appJson.android.backgroundColor).toBeTruthy();
  });

  it('configures the navigation bar rather than leaving it to the platform', () => {
    expect(appJson.androidNavigationBar).toBeTruthy();
    expect(appJson.androidNavigationBar.barStyle).toBe('light-content');
  });

  it('actually calls into expo-system-ui and expo-navigation-bar at runtime', () => {
    const chrome = code('hooks/useSystemChrome.ts');
    expect(chrome).toMatch(/SystemUI\.setBackgroundColorAsync/);
    expect(chrome).toMatch(/^import \* as NavigationBar from 'expo-navigation-bar'/m);
    expect(chrome).toMatch(/NavigationBar\.setBackgroundColorAsync/);
    expect(chrome).toMatch(/NavigationBar\.setButtonStyleAsync/);
    expect(code('app/_layout.tsx')).toMatch(/<SystemChrome \/>/);
  });
});

describe('the transfer CTA clears the Android navigation bar', () => {
  const transfer = code('app/send-external.tsx');

  it('is pinned outside the scroll list', () => {
    expect(transfer).toMatch(/styles\.ctaBar/);
    expect(transfer.indexOf('styles.ctaBar')).toBeGreaterThan(transfer.indexOf('</ScrollView>'));
  });

  it('offsets by the real bottom inset, with a floor for devices reporting zero', () => {
    expect(transfer).toMatch(/Math\.max\(insets\.bottom, 12\)/);
  });

  it('constrains the scroll view so the bar cannot overlay the last field', () => {
    expect(transfer).toMatch(/<ScrollView\s+style=\{styles\.flex\}/);
    expect(transfer).toMatch(/flex: \{ flex: 1 \}/);
  });
});
