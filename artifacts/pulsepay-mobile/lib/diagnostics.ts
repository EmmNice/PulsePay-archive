/**
 * lib/diagnostics.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * The side-effecting half of on-device diagnostics: what build is this, is pinning on,
 * and what happens when we actually try to reach things.
 *
 * See `diagnosticsLogic.ts` for why this exists at all. Short version: the app knows why
 * it cannot connect and we do not, and closing that gap by asking a customer to attach a
 * laptop and run `adb logcat` is not a plan.
 *
 * Everything here is read-only and safe to run from an error screen. No storage is written,
 * no session is touched, and the probes carry no credentials.
 */

import { API_BASE } from './apiBase';
import { isPinningEnabled } from './appHardening';
import type { ProbeOutcome, ProbeResult } from './diagnosticsLogic';

/**
 * The last result from `initializeAppTransportSecurity`, recorded by `DeviceIntegrityGate`.
 *
 * Held here rather than inside `appHardening.ts` so that module's exported surface — which
 * several tests read as source — stays exactly as it is. The gate already awaits this value
 * and previously discarded it; now it hands it over.
 */
let pinningResult: { enabled: boolean; reason?: string } | null = null;

export function recordPinningResult(result: { enabled: boolean; reason?: string }): void {
  pinningResult = result;
}

export function lastPinningResult(): { enabled: boolean; reason?: string } | null {
  return pinningResult;
}

/** Test seam — module state would otherwise leak between cases. */
export function __resetDiagnosticsForTests(): void {
  pinningResult = null;
}

/**
 * Where the probes point.
 *
 * The neutral target is the whole point of having more than one: it separates "this phone
 * has no internet" from "this phone has internet but cannot reach PulsePay", which are
 * indistinguishable to a customer and completely different to us.
 *
 * `generate_204` is used because it returns an empty 204 — no payload to download on a
 * customer's mobile data, and it is the endpoint Android itself uses for its own captive
 * portal check, so a network that permits normal browsing will permit this.
 */
export const PROBE_TARGETS: readonly { label: string; url: string; isOurs: boolean }[] = [
  { label: 'PulsePay API', url: `${API_BASE}/api/health`, isOurs: true },
  { label: 'PulsePay site', url: API_BASE, isOurs: true },
  { label: 'Internet reference', url: 'https://clients3.google.com/generate_204', isOurs: false },
];

const PROBE_TIMEOUT_MS = 10_000;

/**
 * Try one target and report exactly what happened.
 *
 * Never throws. The ERROR NAME AND MESSAGE are the payload — "Network request failed" is
 * what the app already shows and it is useless on its own, so the name is captured
 * separately and both are surfaced verbatim rather than being reworded.
 */
async function probe(target: { label: string; url: string; isOurs: boolean }): Promise<ProbeResult> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(target.url, {
      method: 'GET',
      /*
       * No credentials and no custom headers. This must not be able to act on the
       * customer's behalf, and adding headers could change whether an intermediary
       * permits it — which would make the probe measure something other than the app's
       * ordinary connectivity.
       */
      signal: controller.signal,
    });
    const outcome: ProbeOutcome = { ok: true, status: res.status, ms: Date.now() - started };
    return { ...target, outcome };
  } catch (err) {
    const outcome: ProbeOutcome = {
      ok: false,
      ms: Date.now() - started,
      errorName: err instanceof Error ? err.name : typeof err,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
    return { ...target, outcome };
  } finally {
    clearTimeout(timer);
  }
}

/** Run every probe. Sequential, so a slow one cannot be blamed on contention. */
export async function runProbes(): Promise<ProbeResult[]> {
  const out: ProbeResult[] = [];
  for (const target of PROBE_TARGETS) out.push(await probe(target));
  return out;
}

export interface BuildInfo {
  version: string;
  buildNumber: string;
  apiBase: string;
  pinningConfigured: boolean;
  pinningResult: string;
  platform: string;
  osVersion: string;
  /**
   * ── WHICH JAVASCRIPT IS ACTUALLY RUNNING ────────────────────────────────────
   *
   * The fields below exist because of a failure that cost days and could not be diagnosed from
   * anything the app displayed.
   *
   * Backend fixes were deployed and verified from outside. Provider vends were verified directly
   * against VTpass — airtime, data, electricity and DStv all returning TRANSACTION SUCCESSFUL. And
   * the app still did not work, so the natural conclusion was that the server was lying.
   *
   * It was not. The phone was running JavaScript published the previous evening, and there was no
   * way for anybody — customer or engineer — to tell. `version` and `buildNumber` above cannot
   * answer it: both are read from `expoConfig`, which is part of the UPDATE MANIFEST, so an OTA
   * replaces them. They describe the bundle's idea of itself, not when it was published or whether
   * anything newer exists.
   *
   * There are two independent ways to be frozen, and neither reports an error anywhere:
   *
   *   `channel`         a build only receives updates published to ITS channel. The `production`
   *                     channel has never had a single update published to it, so a store build is
   *                     permanently stuck on the bundle it was compiled with — for ever, with no
   *                     recovery except a new binary.
   *   `runtimeVersion`  the policy is `nativeVersion`, so an update only reaches builds made from
   *                     the same version + versionCode. A phone on `1.0.0(21)` cannot see anything
   *                     published for `1.0.0(22)`.
   *
   * `bundleCreatedAt` is the field that settles it in one glance: if it is hours or days old, the
   * phone is not running what was just shipped, and no amount of backend debugging will help.
   */
  /** Which channel this BINARY subscribes to. Updates published elsewhere never arrive. */
  updateChannel: string;
  /** The runtime this binary polls for. Updates built for another runtime are invisible to it. */
  updateRuntimeVersion: string;
  /** The running bundle's id, or null when it is the one compiled into the binary. */
  updateId: string | null;
  /** When the running bundle was PUBLISHED. Null means it is the embedded one. */
  bundleCreatedAt: string | null;
  /**
   * True when no OTA has ever been applied — the app is running the JavaScript compiled into the
   * binary. On a build whose channel has no updates this is permanent, which is the worst case
   * because everything looks completely normal.
   */
  runningEmbeddedBundle: boolean;
  /** Whether this build checks for updates at all. False in Expo Go and dev clients. */
  updatesEnabled: boolean;
}

/**
 * What build is this, and how is its transport configured?
 *
 * `buildNumber` is the single most valuable field on the whole screen. Three separate
 * rounds of this investigation were confused by not knowing whether a handset was running
 * the build that contained the fix — a question no screenshot could answer, because nothing
 * in the app displayed its own version.
 */
export async function collectBuildInfo(): Promise<BuildInfo> {
  const [{ Platform }, Constants, Updates] = await Promise.all([
    import('react-native'),
    import('expo-constants').then((m) => m.default),
    /*
     * Imported defensively. `expo-updates` is a native module, so in an environment without it —
     * Expo Go, a bare dev client, a unit test — reading these throws. A diagnostics screen that
     * crashes is worse than one missing a row, and this screen is reachable FROM an error state.
     */
    import('expo-updates').catch(() => null),
  ]);

  const result = lastPinningResult();

  /*
   * Every field read through a try/catch of its own reason: `expo-updates` throws rather than
   * returning undefined when updates are disabled for the build, and one unavailable property must
   * not blank the other five.
   */
  const readUpdate = <T,>(read: () => T, fallback: T): T => {
    try {
      return read();
    } catch {
      return fallback;
    }
  };

  return {
    version: Constants.expoConfig?.version ?? 'unknown',
    buildNumber: String(
      Constants.expoConfig?.android?.versionCode ??
        (Constants as unknown as { nativeBuildVersion?: string }).nativeBuildVersion ??
        'unknown',
    ),
    apiBase: API_BASE,
    pinningConfigured: isPinningEnabled(),
    pinningResult: result
      ? result.enabled
        ? 'active'
        : `not active (${result.reason ?? 'unknown reason'})`
      : 'not yet attempted',
    platform: Platform.OS,
    osVersion: String(Platform.Version),

    updateChannel: readUpdate(() => Updates?.channel ?? '(none)', '(unavailable)') || '(none)',
    updateRuntimeVersion: readUpdate(
      () => Updates?.runtimeVersion ?? '(unknown)',
      '(unavailable)',
    ),
    updateId: readUpdate(() => Updates?.updateId ?? null, null),
    /*
     * `createdAt` is a Date on the native side. Serialised to ISO here so the whole BuildInfo object
     * stays copy-pasteable as text — the entire point of this screen is that a customer can
     * photograph or paste it.
     */
    bundleCreatedAt: readUpdate(
      () => (Updates?.createdAt ? new Date(Updates.createdAt).toISOString() : null),
      null,
    ),
    runningEmbeddedBundle: readUpdate(() => Updates?.isEmbeddedLaunch === true, false),
    updatesEnabled: readUpdate(() => Updates?.isEnabled === true, false),
  };
}
