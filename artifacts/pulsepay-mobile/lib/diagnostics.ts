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
  const [{ Platform }, Constants] = await Promise.all([
    import('react-native'),
    import('expo-constants').then((m) => m.default),
  ]);

  const result = lastPinningResult();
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
  };
}
