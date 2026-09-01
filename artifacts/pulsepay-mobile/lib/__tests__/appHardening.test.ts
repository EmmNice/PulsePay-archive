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
 *     no dismissible warning — and is mounted above everything in the root
 *     layout that touches the network or storage, so it runs before the first
 *     request or Keystore read;
 *   - the ERROR BOUNDARY is above the gate. The gate is the only place the app
 *     calls third-party native modules during launch, and while it was outermost
 *     a throw in it was uncatchable — the app died with no screen and no report;
 *   - the pinned hashes are the ones the production host actually serves. They
 *     were not: the "issuing intermediate" pin matched none of the four
 *     certificates in the chain, leaving the app single-pinned on a root that
 *     newer Android trust stores never reach;
 *   - the native pinning call is bounded by a timeout, because the gate awaits it
 *     before rendering and a promise that never settles is an app that never opens.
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

describe('root layout: the gate runs before anything that could need it', () => {
  const src = codeOnly(read('app/_layout.tsx'));
  const at = (component: string) => {
    const i = src.indexOf(`<${component}`);
    expect(i, `${component} not found in the root layout`).toBeGreaterThan(-1);
    return i;
  };

  it('runs the gate before the first network call or storage read', () => {
    /*
     * This used to assert `DeviceIntegrityGate` wrapped `SafeAreaProvider` — i.e. that the
     * gate was literally outermost. That was a proxy for the real requirement, and the proxy
     * was costly: being outermost also put the gate ABOVE the error boundary, and the gate
     * is the only place the app calls third-party native modules during launch. A throw
     * there was uncatchable and killed the app with no screen and no crash report.
     *
     * The actual requirement is stated here instead. A request that goes out before pinning
     * is installed is unpinned; a Keystore read before the root check assumes a sandbox that
     * may be gone. These four components do one or the other when they mount, and the gate
     * is still above all of them.
     */
    for (const consumer of ['QueryClientProvider', 'ThemeProvider', 'AuthProvider', 'AppLockGate']) {
      expect(at('DeviceIntegrityGate'), `${consumer} must be below the gate`).toBeLessThan(
        at(consumer),
      );
    }
  });

  it('puts the error boundary ABOVE the gate, so a failure in it is catchable', () => {
    expect(at('ErrorBoundary')).toBeLessThan(at('DeviceIntegrityGate'));
  });

  it('keeps the boundary inside SafeAreaProvider, because ErrorFallback needs its insets', () => {
    // A fallback screen that cannot render is not a fallback. `ErrorFallback` calls
    // `useSafeAreaInsets()`, so the provider has to be above the boundary — which is the one
    // and only reason SafeAreaProvider is outside the gate.
    expect(at('SafeAreaProvider')).toBeLessThan(at('ErrorBoundary'));
    expect(codeOnly(read('components/ErrorFallback.tsx'))).toContain('useSafeAreaInsets');
  });
});

describe('certificate pinning is NOT enforced by default', () => {
  const src = codeOnly(read('lib/appHardening.ts'));

  it('requires an explicit build-time flag to enable', () => {
    /*
     * The reason this is the default, stated once so it is not "tidied" back:
     *
     * pulsepay.com.ng's certificate is provisioned by the hosting platform. On 2026-09-01
     * at 06:42 UTC it was reissued by a DIFFERENT certificate authority — Let's Encrypt
     * (leaf → YR2 → Root YR → ISRG Root X1, RSA) to Google Trust Services
     * (leaf → WE1 → GTS Root R4, EC). Every pinned key became invalid at once, and because
     * `initializeSslPinning` validates nothing against the live chain, the app reported
     * success and then failed every request. Customers could not sign in.
     *
     * We do not choose that CA, are not told when it changes, and cannot pin a key we will
     * not be told about. Correcting the pins fixes one morning and guarantees the same
     * outage on the next rotation — and a pinned build that locks customers out cannot be
     * recovered remotely, only by every customer reinstalling.
     */
    expect(src).toContain('SSL_PINNING_ENABLED');
    expect(src).toMatch(/EXPO_PUBLIC_SSL_PINNING/);
  });

  it('returns "disabled" and touches nothing when the flag is unset', () => {
    const fn = src.slice(src.indexOf('export async function initializeAppTransportSecurity'));
    const body = fn.slice(0, fn.indexOf('} catch'));
    expect(body).toMatch(/if \(!SSL_PINNING_ENABLED\)/);
    expect(body).toMatch(/reason: "disabled"/);
  });

  it('checks the flag BEFORE importing the native module or replacing the client', () => {
    /*
     * Ordering matters, not just the outcome. `initializeSslPinning` replaces React
     * Native's OkHttp client factory, and that replacement is what made every request fail
     * once the pins stopped matching. "Initialise, then decide" would still have swapped
     * the client. Off must mean untouched.
     */
    const fn = src.slice(src.indexOf('export async function initializeAppTransportSecurity'));
    const flagAt = fn.indexOf('SSL_PINNING_ENABLED');
    const importAt = fn.indexOf('react-native-ssl-public-key-pinning');
    const initAt = fn.indexOf('initializeSslPinning(');
    expect(flagAt).toBeGreaterThan(-1);
    expect(flagAt).toBeLessThan(importAt);
    expect(flagAt).toBeLessThan(initAt);
  });

  it('accepts only explicit affirmative values, so a typo means off', () => {
    // A control that fails closed on an unclear value. "off"/"no"/"" must not enable it.
    const decl = src.slice(src.indexOf('const SSL_PINNING_ENABLED'));
    const list = decl.slice(0, decl.indexOf(']'));
    expect(list).toContain('"1"');
    expect(list).toContain('"true"');
    expect(list).not.toContain('"0"');
    expect(list).not.toContain('"false"');
  });
});

describe('SSL pin values match the live certificate chain', () => {
  const src = codeOnly(read('lib/appHardening.ts'));
  const pins = (() => {
    const match = src.match(/PULSEPAY_PUBLIC_KEY_HASHES\s*=\s*\[([\s\S]*?)\]\s*as const/);
    expect(match, 'pin array not found').toBeTruthy();
    return (match![1].match(/"([A-Za-z0-9+/=]{40,})"/g) ?? []).map((h) => h.slice(1, -1));
  })();

  /*
   * The chain `scripts/print-pins.mjs` reports for pulsepay.com.ng, leaf excluded.
   *
   * Committed as an expectation so a wrong value fails here rather than on a customer's
   * phone. This CANNOT tell you the server still presents this chain — only a live handshake
   * does that, which is what the script is for — but it does pin the constants against a set
   * that was actually observed, which is precisely what was missing before.
   */
  const OBSERVED = {
    // Google Trust Services — the chain served from 2026-09-01 06:42 UTC.
    'WE1 (current issuing intermediate)': 'kIdp6NNEd8wsugYyyIYFsi1ylMCED3hZbSR8ZFsa/A4=',
    'GTS Root R4 (current anchor)': 'mEflZT5enoR1FuXLgYYGqnVEoZvmf9c2bVBpiOjYQ0c=',
    // Let's Encrypt — the previous chain, retained so a staggered rollout strands nobody.
    'YR2 (previous intermediate)': 'nWN7PSep5XDQdge5zK24CnCRXHr3KvzhKEGxsdqCX9E=',
    'Root YR (previous anchor)': 'fk6IOKit1ild5647BH06ujSIq5XbCgqlbYl6ANhhi88=',
    'ISRG Root X1 (previous anchor)': 'C5+lpZ7tcVwmwQIMcRtPbsQtWLABXhQzejna0wHFr8M=',
  };

  it('covers BOTH certificate authorities, because the CA changed under us', () => {
    /*
     * The list spans two CAs on purpose. A pin set covering only the current chain would
     * lock out any device still reaching an edge that serves the previous certificate
     * during a rollout — and the rollout is the moment pinning is most likely to bite.
     */
    expect(pins.length).toBeGreaterThanOrEqual(4);
  });

  for (const [name, pin] of Object.entries(OBSERVED)) {
    it(`pins ${name}`, () => {
      expect(pins).toContain(pin);
    });
  }

  it('no longer pins the value that was in no chain at all', () => {
    /*
     * `LoMHBotttiDko50Gi13uXW71eIy7LAttI+rYT8wXF4w=` was described in this file as extracted
     * from a live handshake against production. It matched none of the four certificates the
     * host actually serves, which left the app effectively single-pinned on ISRG Root X1 —
     * and a device whose trust store terminates the chain at "Root YR" never reaches that,
     * so no pin matched and every HTTPS request to the API failed pinning.
     *
     * Including the crash report, which travels over the same pinned host.
     */
    expect(pins).not.toContain('LoMHBotttiDko50Gi13uXW71eIy7LAttI+rYT8wXF4w=');
  });

  it('pins both trust anchors, because which one is used is the DEVICE\'s choice', () => {
    // The assumption that broke this: which certificate terminates the verified chain is a
    // property of the trust store, not of our server.
    expect(pins).toContain('fk6IOKit1ild5647BH06ujSIq5XbCgqlbYl6ANhhi88=');
    expect(pins).toContain('C5+lpZ7tcVwmwQIMcRtPbsQtWLABXhQzejna0wHFr8M=');
  });

  it('does not pin the leaf, which renews every 60-90 days with a new key', () => {
    expect(pins).not.toContain('gLlSPN71JnuzNN/nIyhPJub1ysxJkV7ZjgbH7qPKi5E=');
  });

  it('ships the script that re-derives these, so the comment is not the only evidence', () => {
    const script = read('scripts/print-pins.mjs');
    expect(script).toContain('createPublicKey');
    expect(script).toContain('sha256');
    expect(script).toContain('pulsepay.com.ng');
  });
});

describe('pinning cannot hang the launch', () => {
  const src = codeOnly(read('lib/appHardening.ts'));

  it('bounds the native pinning call with a timeout', () => {
    /*
     * `DeviceIntegrityGate` awaits this before it will render anything, above the error
     * boundary. A native promise that never settles is therefore not a slow launch but a
     * permanent one: the gate keeps returning its blank placeholder, the splash has already
     * been handed over, and nothing threw, so no boundary and no catch can see it.
     *
     * Reachable: react-native-ssl-public-key-pinning@1.2.6 detects the New Architecture via
     * `global.__turboModuleProxy`, which RN 0.81 removed, so it always takes its legacy
     * NativeModules path through the interop layer.
     */
    expect(src).toContain('PIN_INIT_TIMEOUT_MS');
    expect(src).toMatch(/PIN_INIT_TIMEOUT_MS\s*=\s*[\d_]+/);
    const fn = src.slice(src.indexOf('export async function initializeAppTransportSecurity'));
    expect(fn).toMatch(/withTimeout\(\s*initializeSslPinning\(/);
  });

  it('reports a timeout distinctly from a rejection', () => {
    // "Never answered" and "said no" have different causes and different fixes.
    expect(src).toMatch(/reason:\s*"timeout"/);
  });

  it('still fails OPEN on timeout — ordinary HTTPS continues to apply', () => {
    const fn = src.slice(
      src.indexOf('export async function initializeAppTransportSecurity'),
      src.indexOf('export type CompromisedDeviceCheck'),
    );
    const catchBlock = fn.slice(fn.indexOf('} catch'));
    expect(catchBlock).toContain('reason: "timeout"');
    expect(catchBlock).toContain('reason: "error"');
    expect(catchBlock).not.toMatch(/throw/);
  });

  it('clears the timer on both outcomes, so a success does not hold the closure alive', () => {
    const helper = src.slice(src.indexOf('async function withTimeout'));
    expect(helper).toContain('clearTimeout');
    expect(helper).toContain('} finally {');
  });
});
