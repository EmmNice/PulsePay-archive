import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (relative: string) => readFileSync(join(__dirname, '..', '..', relative), 'utf8');

const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('SSL pinning configuration', () => {
  it('pins the CAs that actually sign pulsepay.com.ng (Amazon Root CA 1 and Starfield Services G2)', () => {
    // Live chain, 2026-11-01. If CloudFront ever moves off Amazon Trust Services these must change
    // BEFORE the certificate does, or every phone with pinning on is locked out.
    expect(src).toContain('"++MBgDH5WGvL9Bcn5Be30cRcL0f5O+NyoXuWtQdX1aI="');
    expect(src).toContain('"KwccWaCgrnaw6tsrrSO61FgLacNgG2MMLq8GE6+oP5I="');
  });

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
    const apiSrc = read('lib/apiBase.ts');
    const hostMatch = src.match(/PULSEPAY_HOST\s*=\s*"([^"]+)"/);
    expect(hostMatch).toBeTruthy();
    expect(apiSrc).toContain(hostMatch![1]);
  });

  it('still resolves API_BASE through apiBase.ts, so the pin check reads the live value', () => {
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
    const fn = src.slice(src.indexOf('export function checkCompromisedDevice'));
    expect(fn).toContain('JailMonkey.isJailBroken()');
    expect(fn, 'trustFall pulls in mock-location capability').not.toContain('trustFall');
    expect(fn, 'mock-location must not gate access to the app').not.toContain('canMockLocation');
  });

  it('gives one reason, about root, with no mention of location spoofing', () => {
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
    expect(at('SafeAreaProvider')).toBeLessThan(at('ErrorBoundary'));
    expect(codeOnly(read('components/ErrorFallback.tsx'))).toContain('useSafeAreaInsets');
  });
});

describe('certificate pinning is NOT enforced by default', () => {
  const src = codeOnly(read('lib/appHardening.ts'));

  it('requires an explicit build-time flag to enable', () => {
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
    const fn = src.slice(src.indexOf('export async function initializeAppTransportSecurity'));
    const flagAt = fn.indexOf('SSL_PINNING_ENABLED');
    const importAt = fn.indexOf('react-native-ssl-public-key-pinning');
    const initAt = fn.indexOf('initializeSslPinning(');
    expect(flagAt).toBeGreaterThan(-1);
    expect(flagAt).toBeLessThan(importAt);
    expect(flagAt).toBeLessThan(initAt);
  });

  it('accepts only explicit affirmative values, so a typo means off', () => {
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

  // The host moved to CloudFront + ACM; the chain was re-derived with scripts/print-pins.mjs on 2026-11-01:
  // pulsepay.com.ng <- Amazon RSA 2048 M01 <- Amazon Root CA 1 <- Starfield Services Root CA G2.
  const OBSERVED = {
    'Amazon Root CA 1 (live anchor)': '++MBgDH5WGvL9Bcn5Be30cRcL0f5O+NyoXuWtQdX1aI=',
    'Starfield Services Root CA G2 (live cross-sign anchor)': 'KwccWaCgrnaw6tsrrSO61FgLacNgG2MMLq8GE6+oP5I=',
    'Amazon Root CA 2 (ACM RSA 4096)': 'f0KW/FtqTjs108NpYj42SrGvOB2PpxIVM8nWxjPqJGE=',
    'Amazon Root CA 3 (ACM ECDSA P-256)': 'NqvDJlas/GRcYbcWE8S/IceH9cq77kg0jVhZeAPXq8k=',
    'Amazon Root CA 4 (ACM ECDSA P-384)': '9+ze1cZgR9KO1kZrVDxA4HQ6voHRCSVNz4RdTCx4U8U=',
    'Starfield Class 2 (anchor on old Android trust stores)': 'FfFKxFycfaIz00eRZOgTf+Ne4POK6FgYPwhBDqgqxLQ=',
  };

  it('covers every Amazon Trust Services root ACM can issue under', () => {
    expect(pins.length).toBeGreaterThanOrEqual(4);
  });

  for (const [name, pin] of Object.entries(OBSERVED)) {
    it(`pins ${name}`, () => {
      expect(pins).toContain(pin);
    });
  }

  it('no longer pins the previous host\'s CAs (Google Trust Services / Let\'s Encrypt), which no longer sign this host', () => {
    for (const old of ['kIdp6NNEd8wsugYyyIYFsi1ylMCED3hZbSR8ZFsa/A4=', 'mEflZT5enoR1FuXLgYYGqnVEoZvmf9c2bVBpiOjYQ0c=', 'C5+lpZ7tcVwmwQIMcRtPbsQtWLABXhQzejna0wHFr8M=']) {
      expect(pins).not.toContain(old);
    }
  });

  it('does not pin the leaf or the ACM intermediate, both of which rotate', () => {
    expect(pins).not.toContain('xOLDRvhUSn9h9UrOYCpHFoz+lLuH0mz1EkIK/FplXfU=');
    expect(pins).not.toContain('DxH4tt40L+eduF6szpY6TONlxhZhBd+pJ9wbHlQ2fuw=');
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
    expect(src).toContain('PIN_INIT_TIMEOUT_MS');
    expect(src).toMatch(/PIN_INIT_TIMEOUT_MS\s*=\s*[\d_]+/);
    const fn = src.slice(src.indexOf('export async function initializeAppTransportSecurity'));
    expect(fn).toMatch(/withTimeout\(\s*initializeSslPinning\(/);
  });

  it('reports a timeout distinctly from a rejection', () => {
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
