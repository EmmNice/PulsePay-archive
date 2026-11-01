import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

describe('screenshots and screen recording are blocked in the app (and on the secret screens on their own)', () => {
  it.each([
    ['components/PinKeypad.tsx', 'every PIN pad: payments, checkout, step-up, app lock'],
    ['app/card-detail.tsx', 'full card number and CVV'],
    ['app/transaction-detail.tsx', 'receipts'],
    ['app/(auth)/pin-setup.tsx', 'setting a PIN'],
    ['app/pin-change.tsx', 'changing a PIN'],
    ['app/duress-pin.tsx', 'the duress PIN'],
    ['app/account-recovery.tsx', 'account recovery codes and password'],
  ])('%s (%s)', (file) => {
    expect(read(file)).toMatch(/useSecureScreen\('[a-z-]+'\)/);
  });

  it('each mount holds its own key, so closing a sheet cannot unprotect the screen under it', () => {
    const src = read('lib/secureScreen.ts');
    expect(src).toContain('useId()');
    expect(src).toContain('const key = `pulsepay:${label}:${id}`');
    expect(src).toContain('preventScreenCaptureAsync(key)');
    expect(src).toContain('allowScreenCaptureAsync(key)');
  });

  it('only blocks while the customer has the switch on', () => {
    const src = read('lib/secureScreen.ts');
    expect(src).toMatch(/if \(!enabled\) return;\s*void preventScreenCaptureAsync\(key\)/);
  });

  it('covers every screen of the app: one guard at the root, following the same switch', () => {
    const layout = read('app/_layout.tsx');
    expect(layout).toContain('useAppScreenshotBlocking();');
    const src = read('lib/secureScreen.ts');
    expect(src).toMatch(/export function useAppScreenshotBlocking\(\)[\s\S]*?const \{ enabled \} = useScreenshotBlocking\(\);[\s\S]*?if \(!enabled\) return;[\s\S]*?preventScreenCaptureAsync\(key\)/);
    // Hooks must run before the root layout's early returns.
    expect(layout.indexOf('useAppScreenshotBlocking();')).toBeLessThan(layout.indexOf('if (!fontsLoaded && !fontError) return null;'));
  });

  it('the customer can turn it off and on in Security', () => {
    const src = read('app/security.tsx');
    expect(src).toContain('title="Block screenshots"');
    expect(src).toContain('toggle={screenshots.enabled}');
    expect(src).toContain('onPress={screenshots.toggle}');
  });
});

describe('the stored preference', () => {
  it('is on unless the customer turned it off', async () => {
    const { parseBlockScreenshots } = await import('../secureScreenPreference');
    expect(parseBlockScreenshots(null)).toBe(true);
    expect(parseBlockScreenshots(undefined)).toBe(true);
    expect(parseBlockScreenshots('1')).toBe(true);
    expect(parseBlockScreenshots('0')).toBe(false);
  });
});
