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

  it('derives the id from hardware (restored in v22), not from Math.random alone', () => {
    /*
     * THE bug. A random id in SecureStore is destroyed by uninstall, so a reinstall on the same
     * phone looked like a new device — which trips `bindingStepUp` on the server, which applies
     * the CBN ₦20,000 / 24-hour ceiling. The customer had been using that phone all along.
     */
    /*
     * ── INVERTED. The derivation was REMOVED, and this now pins that. ──────────
     *
     * `expo-application` and `expo-crypto` are not in the v20 binary, so on every installed
     * device the derivation returned null and the stored random id was already what got used.
     * It was dead on arrival. It was also guarded by a lazy `require` in a try/catch — a correct
     * guard — and the app still crashed on launch on every OTA, so the reference itself was
     * removed: a guard still puts the module in the bundle, and the bundle was what failed.
     *
     * The assertions are kept and inverted rather than deleted, so the ₦20,000 / reinstall bug
     * stays pinned from the other side. It is an OPEN bug, recorded in
     * `lib/nativeBinaryContract.ts` under DEFERRED_UNTIL_NATIVE_BUILD, to be restored in the
     * same change that ships a new APK.
     */
    // RE-INVERTED for v22: the derivation is back. See the note above.
    expect(api).toMatch(/require\('expo-application'\)/);
    expect(api).toMatch(/Application\.getAndroidId/);
    expect(api).toMatch(/getIosIdForVendorAsync/);
    expect(api).toMatch(/deriveHardwareDeviceId/);
    // Hashed with @noble/hashes (pure JS), NOT expo-crypto — the fix adds one native module, not two.
    expect(api).toMatch(/@noble\/hashes/);
    expect(api).not.toMatch(/require\('expo-crypto'\)/);
    // The module is now shipped, not deferred.
    const contract = code('lib/nativeBinaryContract.ts');
    expect(contract).toMatch(/"expo-application"/);
    expect(contract).toMatch(/SHIPPED_VERSION_CODE = 22/);
  });

  it('still falls back to a per-install random id, and still prefers a stored one', () => {
    /*
     * The safety properties that survive the removal. A per-install random value is a worse
     * identifier than a hardware one but a SAFE one: an empty or constant id would hash the same
     * for every device and merge unrelated customers into one "known device".
     */
    expect(api).toMatch(/Math\.random\(\)\.toString\(36\)/);
    expect(api).toMatch(/storage\.get\(DEVICE_ID_KEY\)/);
  });

  it('prefers an already-stored id, so existing installs are not all reset at once', () => {
    /*
     * The migration hazard, and it OUTLIVES the removal of the hardware derivation. Whatever the
     * id is derived from, switching every current customer to a new one in a single release
     * would make them all look like new devices on their next launch — causing at a stroke the
     * mass OTP + ₦20,000 incident this whole area exists to prevent. The stored value must be
     * read and returned before anything else is minted.
     */
    const fn = api.slice(
      api.indexOf('export async function getOrCreateDeviceId'),
      api.indexOf('export', api.indexOf('export async function getOrCreateDeviceId') + 10),
    );
    const storedAt = fn.indexOf('storage.get(DEVICE_ID_KEY)');
    const mintedAt = fn.indexOf('Math.random()');
    expect(storedAt).toBeGreaterThan(-1);
    expect(mintedAt).toBeGreaterThan(storedAt);
    // And it returns early on a hit rather than falling through.
    expect(fn).toMatch(/if \(stored\) return stored;/);
  });

  it('the reinstall fix is shipped in v22, not left deferred', () => {
    /*
     * ── INVERTED, and this is the one that matters most. ───────────────────────
     *
     * These assertions used to check the hardware derivation hashed the SSAID and rejected an
     * all-zero value. The derivation is gone — it could never run on the v20 binary — so
     * checking its internals would be checking absent code.
     *
     * But the BUG it fixed is still real: a customer who reinstalls on the same phone is
     * unrecognisable, trips bindingStepUp, and gets capped at ₦20,000 for 24 hours. Deleting
     * these tests would delete the only record that this is outstanding. So they now assert the
     * deferral is written down where somebody shipping a native build will find it.
     */
    // RE-INVERTED for v22: the fix is SHIPPED, not deferred. The derivation is in api.ts and
    // expo-application is a shipped module. The empty DEFERRED list is checked in
    // nativeBinaryContract.test.ts.
    expect(api).toMatch(/deriveHardwareDeviceId/);
    expect(api).toMatch(/Application\.getAndroidId/);
    const contract = code('lib/nativeBinaryContract.ts');
    expect(contract).toMatch(/"expo-application"/);
    expect(contract).toMatch(/SHIPPED_VERSION_CODE = 22/);
  });

  it('never lets an empty or constant id merge unrelated customers', () => {
    /*
     * The safety property that survives, and must. An empty or constant device id hashes
     * identically for every device, merging unrelated customers into one "known device" — a
     * worse failure than the reinstall bug. A per-install random value is a poor identifier but
     * a unique one.
     */
    expect(api).toMatch(/Math\.random\(\)\.toString\(36\)/);
    expect(api).toMatch(/Date\.now\(\)\.toString\(36\)/);
  });
});

describe('an OTA update does not restart the app under the customer', () => {
  const ota = code('hooks/useOtaUpdates.ts');

  it('never restarts on its own — only when the customer asks', () => {
    /*
     * The reported "it logs me out when an update ships". `reloadAsync` at launch tore down the
     * JS context while `AuthContext.initAuth`'s GET /api/auth/me was in flight, and the fresh
     * mount re-armed `AppLockGate`, which fails closed. The customer saw the retry screen, the
     * biometric lock, or the login form — all of which read as a logout.
     *
     * ## Narrowed from "never calls reloadAsync"
     *
     * A blanket ban was the right first move and the wrong long-term rule, because it also banned
     * the one restart that is safe — and the absence of that restart produced its own report: "the
     * subscription have not changed", about a change that had shipped, been published, and was
     * sitting downloaded on the phone. `expo-updates` applies a fetched bundle only at the next COLD
     * start, resuming from background is not one, and nothing on screen said so. Invisible is
     * indistinguishable from broken.
     *
     * What made the old call unsafe was that it was UNREQUESTED and badly timed, not the API. So the
     * property is now stated precisely: the launch and foreground path must not restart the app, and
     * `reloadAsync` may appear exactly once, in the exported function a customer's tap calls.
     * `updateReady.test.ts` covers the prompt, the consent and the single-fire latch.
     */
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
    /*
     * The other half. Downloading silently and applying at some future cold start is what made a
     * shipped fix look like a fix that had not happened.
     */
    expect(ota).toMatch(/notifyUpdateReady\(\)/);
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

  it('actually calls into expo-system-ui and expo-navigation-bar at runtime', () => {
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
    /*
     * RE-INVERTED for v22: expo-navigation-bar is now in the binary, so the nav-bar background
     * and button colour ARE set at runtime. This is what removes the white band along the
     * bottom of Data / Bank / Utility screens that the window background alone left under
     * edge-to-edge (Expo ignores app.json's androidNavigationBar.backgroundColor there).
     */
    expect(chrome).toMatch(/^import \* as NavigationBar from 'expo-navigation-bar'/m);
    expect(chrome).toMatch(/NavigationBar\.setBackgroundColorAsync/);
    expect(chrome).toMatch(/NavigationBar\.setButtonStyleAsync/);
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

  it('constrains the scroll view so the bar cannot overlay the last field', () => {
    /*
     * This used to assert `paddingBottom: 120` on `content`, described as clearance "without
     * [which] the last field cannot be scrolled clear of the button".
     *
     * That was insurance against an ambiguity rather than a fix for it. The bar is a sibling
     * AFTER `</ScrollView>` (asserted above), so it only overlays anything if the ScrollView
     * grows past it — which, with no explicit flex on the ScrollView, depended on React
     * Native's default sizing. Nobody could state which it was, so 120px was reserved in case.
     *
     * Pinning the ScrollView to `flex: 1` settles it: it takes the space left above the bar and
     * the bar covers nothing. The clearance then became dead air at the end of the form, and it
     * was enough on its own to make a form that fits scroll — which is what was reported.
     *
     * The invariant worth holding is this one, not the magic number.
     */
    expect(transfer).toMatch(/<ScrollView\s+style=\{styles\.flex\}/);
    expect(transfer).toMatch(/flex: \{ flex: 1 \}/);
  });
});
