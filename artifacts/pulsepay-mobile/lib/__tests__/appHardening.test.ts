/**
 * App hardening — certificate pinning and root/jailbreak detection.
 *
 * `lib/appHardening.ts` imports `react-native`, `jail-monkey` and
 * `react-native-ssl-public-key-pinning`, none of which have a plain-Node build
 * a bundler-free test runner can execute — the same constraint documented in
 * `lockPolicy.ts` / `appLock.ts` and `biometricLoginDisplay.ts` /
 * `biometricLogin.ts`. So this file asserts the properties that matter from
 * SOURCE, the technique used throughout this codebase for exactly this reason.
 *
 * What is pinned:
 *   - two public-key hashes are configured, not one — required by iOS, and the
 *     second (root CA) is what survives an intermediate-CA rotation without an
 *     emergency app-store release;
 *   - an expiry date is set on the pin configuration, so an abandoned app fails
 *     back to ordinary certificate validation rather than being permanently
 *     unable to reach its own API;
 *   - pinning is skipped, not thrown, on web and when the native module is
 *     unavailable (Expo Go) — a development-only gap, not a production one;
 *   - the compromised-device check blocks on root/jailbreak alone, and reports
 *     "not compromised" rather than
 *     throwing when the native module fails to link;
 *   - the gate component blocks rendering entirely on a compromised device —
 *     no dismissible warning — and is mounted OUTSIDE every other provider in
 *     the root layout, so it runs before any network call or storage read.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (relative: string) => readFileSync(join(__dirname, '..', '..', relative), 'utf8');

const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('SSL pinning configuration', () => {
  const src = codeOnly(read('lib/appHardening.ts'));

  it('pins at least two public key hashes', () => {
    const match = src.match(/PULSEPAY_PUBLIC_KEY_HASHES\s*=\s*\[([\s\S]*?)\]/);
    expect(match).toBeTruthy();
    const hashes = (match![1].match(/"[A-Za-z0-9+/=]{20,}="/g) ?? []).length;
    expect(hashes).toBeGreaterThanOrEqual(2);
  });

  it('every configured hash looks like a base64-encoded SHA-256 digest (44 chars incl. padding)', () => {
    const match = src.match(/PULSEPAY_PUBLIC_KEY_HASHES\s*=\s*\[([\s\S]*?)\]/);
    const hashes = match![1].match(/"([A-Za-z0-9+/=]+)"/g)!.map((h) => h.slice(1, -1));
    expect(hashes.length).toBeGreaterThanOrEqual(2);
    for (const h of hashes) expect(h).toHaveLength(44);
  });

  it('sets an expiration date on the pin configuration', () => {
    expect(src).toContain('PIN_EXPIRATION_DATE');
    expect(src).toMatch(/PIN_EXPIRATION_DATE\s*=\s*"\d{4}-\d{2}-\d{2}"/);
  });

  it('pins the production API host, matching the default in lib/apiBase.ts', () => {
    /*
     * Reads `lib/apiBase.ts`, which is where `API_BASE` now lives.
     *
     * It used to be declared at the top of `lib/api.ts` and was moved out because that file
     * imports `react-native`, whose Flow-syntax entry point this project's Vitest setup
     * cannot parse — so any module needing only the base URL became untestable by importing
     * it from there. `lib/api.ts` re-exports it, so there is still one definition.
     *
     * The guarantee is unchanged and is the point of the test: the host we pin certificates
     * for must be the host the app actually calls. If those drift, either every request fails
     * pinning or — far worse — requests go somewhere unpinned.
     */
    const apiSrc = read('lib/apiBase.ts');
    const hostMatch = src.match(/PULSEPAY_HOST\s*=\s*"([^"]+)"/);
    expect(hostMatch).toBeTruthy();
    expect(apiSrc).toContain(hostMatch![1]);
  });

  it('still resolves API_BASE through apiBase.ts, so the pin check reads the live value', () => {
    /*
     * Guards the assertion above against being quietly defeated. If someone re-declared
     * `API_BASE` in `lib/api.ts`, the test would keep passing while checking a file the app
     * no longer used.
     */
    const apiSrc = codeOnly(read('lib/api.ts'));
    expect(apiSrc).toContain("from '@/lib/apiBase'");
    expect(apiSrc).not.toMatch(/export const API_BASE\s*=/);
  });

  it('includes subdomains, so a subdomain of the pinned host cannot bypass pinning', () => {
    expect(src).toContain('includeSubdomains: true');
  });

  it('is skipped (not thrown) on web and when the native module is unavailable', () => {
    const fn = src.slice(src.indexOf('export async function initializeAppTransportSecurity'));
    expect(fn).toContain('Platform.OS === "web"');
    expect(fn).toContain('isSslPinningAvailable()');
    // Both paths return a typed "not enabled" result rather than throwing.
    expect(fn).toMatch(/return \{ enabled: false, reason: "unsupported_platform" \}/);
    expect(fn).toMatch(/return \{ enabled: false, reason: "native_module_unavailable" \}/);
  });

  it('fails OPEN on an unexpected initialisation error — ordinary HTTPS still applies', () => {
    const fn = src.slice(
      src.indexOf('export async function initializeAppTransportSecurity'),
      src.indexOf('export type CompromisedDeviceCheck'),
    );
    const catchBlock = fn.slice(fn.indexOf('} catch'));
    expect(catchBlock).toContain('reason: "error"');
    expect(catchBlock).not.toMatch(/throw/);
  });

  it('is idempotent — a second call does not re-initialise', () => {
    const fn = src.slice(src.indexOf('export async function initializeAppTransportSecurity'));
    expect(fn).toContain('if (pinningInitialized)');
    expect(fn).toContain('pinningInitialized = true');
  });
});

describe('compromised-device detection', () => {
  const src = codeOnly(read('lib/appHardening.ts'));

  it('blocks on root/jailbreak ONLY, never on another app holding a mock-location permission', () => {
    /*
     * This used `trustFall()`, which is `isJailBroken() || canMockLocation()`. On Android 6+
     * jail-monkey implements canMockLocation by scanning every installed application and
     * returning true if ANY of them was granted ACCESS_MOCK_LOCATION — a fact about
     * somebody else's app, not about this device's integrity. Several OEM builds ship a
     * system app that holds it, and on those phones PulsePay refused to start and told the
     * customer their device was compromised.
     */
    const fn = src.slice(src.indexOf('export function checkCompromisedDevice'));
    expect(fn).toContain('JailMonkey.isJailBroken()');
    expect(fn, 'trustFall pulls in mock-location capability').not.toContain('trustFall');
    expect(fn, 'mock-location must not gate access to the app').not.toContain('canMockLocation');
  });

  it('gives one reason, about root, with no mention of location spoofing', () => {
    // The old copy told customers their location "can be spoofed by another app, which
    // indicates developer-mode access" — a sentence that is both alarming and, for the
    // phone it was shown on, untrue.
    const fn = src.slice(src.indexOf('export function checkCompromisedDevice'));
    expect(fn).not.toMatch(/spoof/i);
    expect(fn).not.toMatch(/developer-mode/i);
  });

  it('is skipped on web, which has no concept of rooted/jailbroken', () => {
    const fn = src.slice(src.indexOf('export function checkCompromisedDevice'));
    expect(fn.slice(0, 200)).toContain('Platform.OS === "web"');
    expect(fn.slice(0, 200)).toContain('return { compromised: false }');
  });

  it('reports NOT compromised, never throws, when the native module fails to link', () => {
    const fn = src.slice(src.indexOf('export function checkCompromisedDevice'));
    const catchBlock = fn.slice(fn.indexOf('} catch'));
    expect(catchBlock).toContain('return { compromised: false }');
    expect(catchBlock).not.toMatch(/throw/);
  });

  it('names the platform correctly in the customer-facing reason (jailbroken on iOS, rooted on Android)', () => {
    const fn = src.slice(src.indexOf('export function checkCompromisedDevice'));
    expect(fn).toContain('jailbroken');
    expect(fn).toContain('rooted');
    expect(fn).toContain("Platform.OS === \"ios\"");
  });
});

describe('DeviceIntegrityGate: blocks rendering, does not warn-and-continue', () => {
  const src = codeOnly(read('components/DeviceIntegrityGate.tsx'));

  it('renders children only when the device is not blocked', () => {
    // The compromised branch returns its own View and does NOT render
    // `children` — there is no path that shows a warning and then proceeds.
    const blockedBranch = src.slice(src.indexOf('if (blocked)'), src.indexOf('return <>{children}</>;'));
    expect(blockedBranch).not.toContain('{children}');
    expect(src).toContain('return <>{children}</>;');
  });

  it('calls initializeAppTransportSecurity before checking the device', () => {
    const effect = src.slice(src.indexOf('useEffect(() => {'), src.indexOf('if (!checked)'));
    const pinAt = effect.indexOf('initializeAppTransportSecurity()');
    const checkAt = effect.indexOf('checkCompromisedDevice()');
    expect(pinAt).toBeGreaterThan(-1);
    expect(checkAt).toBeGreaterThan(-1);
    expect(pinAt).toBeLessThan(checkAt);
  });

  it('always leaves the deciding state, so a throw cannot become a blank screen forever', () => {
    /*
     * If `setChecked(true)` were skipped the component would keep returning its empty
     * placeholder View: no error, no message, no branding — an app that simply never
     * opens, and nothing the ErrorBoundary above can catch, because a rejected promise in
     * an effect is not a render error.
     */
    const effect = src.slice(src.indexOf('useEffect(() => {'), src.indexOf('if (!checked)'));
    expect(effect).toContain('} finally {');
    const finallyBlock = effect.slice(effect.indexOf('} finally {'));
    expect(finallyBlock).toContain('setChecked(true)');
  });

  it('shows no dismiss/continue affordance on the blocked screen', () => {
    const blockedBranch = src.slice(src.indexOf('if (blocked)'), src.indexOf('return <>{children}</>;'));
    expect(blockedBranch).not.toMatch(/onPress|TouchableOpacity|Button/);
  });
});

describe('root layout: the gate is mounted OUTSIDE every other provider', () => {
  const src = codeOnly(read('app/_layout.tsx'));

  it('DeviceIntegrityGate wraps SafeAreaProvider, not the other way round', () => {
    const gateAt = src.indexOf('<DeviceIntegrityGate>');
    const safeAreaAt = src.indexOf('<SafeAreaProvider>');
    expect(gateAt).toBeGreaterThan(-1);
    expect(safeAreaAt).toBeGreaterThan(-1);
    expect(gateAt).toBeLessThan(safeAreaAt);
  });

  it('is therefore also outside AuthProvider and AppLockGate', () => {
    const gateAt = src.indexOf('<DeviceIntegrityGate>');
    const authAt = src.indexOf('<AuthProvider>');
    const lockAt = src.indexOf('<AppLockGate>');
    expect(gateAt).toBeLessThan(authAt);
    expect(gateAt).toBeLessThan(lockAt);
  });
});
