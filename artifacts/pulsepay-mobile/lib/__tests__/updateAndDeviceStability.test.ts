/**
 * Two reported production bugs, guarded at the source.
 *
 * Neither is reachable by a unit test — one needs a real Android device and a reinstall, the
 * other needs an OTA deploy mid-session. Both are one-line regressions to reintroduce, and both
 * cost the customer something concrete: a ₦20,000 ceiling they did not earn, and an apparent
 * logout. So the properties are pinned against the source.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(MOBILE, p), 'utf8');
/** Comments stripped, so prose describing the old bug is not mistaken for the bug. */
const code = (p: string) =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

describe('the device id survives a reinstall', () => {
  const api = code('lib/api.ts');

  it('derives the id from hardware, not from Math.random alone', () => {
    /*
     * THE bug. A random id in SecureStore is destroyed by uninstall, so a reinstall on the same
     * phone looked like a new device — which trips `bindingStepUp` on the server, which applies
     * the CBN ₦20,000 / 24-hour ceiling. The customer had been using that phone all along.
     */
    expect(api).toMatch(/deriveHardwareDeviceId/);
    expect(api).toMatch(/Application\.getAndroidId\?\.\(\)/);
    expect(api).toMatch(/Application\.getIosIdForVendorAsync\?\.\(\)/);
  });

  it('loads the native modules lazily, so an OTA cannot crash an older build', () => {
    /*
     * `expo-application` and `expo-crypto` are compiled into the binary, not shipped in the JS
     * bundle. An over-the-air update carrying this code CAN land on a build that does not
     * contain them, and a top-level `import` would throw during module evaluation and take the
     * app down on launch — worse than the bug being fixed.
     *
     * So they are `require`d inside the try, and their absence is a normal outcome that falls
     * back to the stored random id. This assertion is the difference between "works on my
     * build" and "cannot break anyone else's".
     */
    expect(api).not.toMatch(/^import \* as Application from/m);
    expect(api).not.toMatch(/^import \* as Crypto from/m);
    expect(api).toMatch(/require\('expo-application'\)/);
    expect(api).toMatch(/require\('expo-crypto'\)/);
    // And it bails rather than calling into a half-present module.
    expect(api).toMatch(/if \(!Application \|\| !Crypto\?\.digestStringAsync\) return null;/);
  });

  it('prefers an already-stored id, so existing installs are not all reset at once', () => {
    /*
     * The migration hazard. Switching every current customer to a hardware-derived id in one
     * release would make them all look like new devices on their next launch — causing exactly
     * the mass OTP + ₦20,000 incident this change exists to prevent. The stored value must be
     * read and returned BEFORE the hardware id is derived.
     */
    const fn = api.slice(
      api.indexOf('export async function getOrCreateDeviceId'),
      api.indexOf('export', api.indexOf('export async function getOrCreateDeviceId') + 10),
    );
    const storedAt = fn.indexOf('storage.get(DEVICE_ID_KEY)');
    const hardwareAt = fn.indexOf('deriveHardwareDeviceId()');
    expect(storedAt).toBeGreaterThan(-1);
    expect(hardwareAt).toBeGreaterThan(storedAt);
    // And it returns early on a hit rather than falling through.
    expect(fn).toMatch(/if \(stored\) return stored;/);
  });

  it('hashes the hardware id rather than transmitting it raw', () => {
    // An SSAID or IDFV sent in clear is a cross-app tracking identifier. We only need
    // stability, not the value.
    expect(api).toMatch(/sha256Hex/);
    expect(api).toMatch(/CryptoDigestAlgorithm\.SHA256/);
  });

  it('never lets an empty hardware id become the id', () => {
    /*
     * `getAndroidId` returns null or a run of zeros on some OEM builds and emulators. An empty
     * deviceId would hash identically for every such device, merging unrelated customers into
     * one "known device" — a worse failure than the one being fixed.
     */
    expect(api).toMatch(/\/\^0\+\$\//);
    expect(api).toMatch(/ssaid\.trim\(\)/);
    // A per-install random value remains the last resort.
    expect(api).toMatch(/Math\.random\(\)/);
  });
});

describe('an OTA update does not restart the app under the customer', () => {
  const ota = code('hooks/useOtaUpdates.ts');

  it('never calls reloadAsync', () => {
    /*
     * The reported "it logs me out when an update ships". `reloadAsync` at launch tore down the
     * JS context while `AuthContext.initAuth`'s GET /api/auth/me was in flight, and the fresh
     * mount re-armed `AppLockGate`, which fails closed. The customer saw the retry screen, the
     * biometric lock, or the login form — all of which read as a logout.
     */
    expect(ota).not.toMatch(/reloadAsync/);
  });

  it('still downloads, so the update lands on the very next launch', () => {
    /*
     * Removing the reload must not mean removing the eager fetch. `expo-updates` applies a
     * downloaded bundle at the next cold start on its own; pre-fetching is what makes that the
     * NEXT launch rather than the one after.
     */
    expect(ota).toMatch(/fetchUpdateAsync/);
    expect(ota).toMatch(/checkForUpdateAsync/);
  });
});

describe('the Android window is never white', () => {
  const appJson = JSON.parse(read('app.json')).expo;

  it('sets a window background, which is what the white band actually was', () => {
    /*
     * With `edgeToEdgeEnabled` the app draws under the system bars, so any pixel a screen does
     * not paint shows the WINDOW colour — and no window colour was set, so it was the platform
     * default, white. Both the top-level and the Android value are needed: the former covers
     * iOS and the JS side, the latter is what goes into the native theme and therefore covers
     * the very first frame before any JS runs.
     */
    expect(appJson.backgroundColor).toBeTruthy();
    expect(appJson.android.backgroundColor).toBeTruthy();
  });

  it('configures the navigation bar rather than leaving it to the platform', () => {
    expect(appJson.androidNavigationBar).toBeTruthy();
    expect(appJson.androidNavigationBar.barStyle).toBe('light-content');
  });

  it('actually calls into expo-system-ui at runtime', () => {
    /*
     * `expo-system-ui` had been a dependency all along and nothing imported it. Static config
     * covers the first frame; only a runtime call can follow the customer's chosen theme.
     */
    const chrome = code('hooks/useSystemChrome.ts');
    /*
     * `expo-system-ui` is imported normally: it has been a dependency since before the current
     * binary was built, so it IS present, which is why the window colour — the actual
     * white-band fix — applies over the air today. `expo-navigation-bar` is new and therefore
     * lazily required, so the button style simply waits for the next native build.
     */
    expect(chrome).toMatch(/SystemUI\.setBackgroundColorAsync/);
    expect(chrome).not.toMatch(/^import \* as NavigationBar from/m);
    expect(chrome).toMatch(/require\('expo-navigation-bar'\)/);
    // And it is mounted.
    expect(code('app/_layout.tsx')).toMatch(/<SystemChrome \/>/);
  });
});

describe('the transfer CTA clears the Android navigation bar', () => {
  const transfer = code('app/send-external.tsx');

  it('is pinned outside the scroll list', () => {
    /*
     * The reported collision: the button was the last child of the ScrollView, so it rendered
     * underneath the on-screen navigation buttons — tapping where it appeared hit Home.
     */
    expect(transfer).toMatch(/styles\.ctaBar/);
    expect(transfer.indexOf('styles.ctaBar')).toBeGreaterThan(transfer.indexOf('</ScrollView>'));
  });

  it('offsets by the real bottom inset, with a floor for devices reporting zero', () => {
    expect(transfer).toMatch(/Math\.max\(insets\.bottom, 12\)/);
  });

  it('reserves scroll clearance for the pinned bar', () => {
    // Without this the last field cannot be scrolled clear of the button.
    expect(transfer).toMatch(/content: \{[^}]*paddingBottom: 120/);
  });
});
