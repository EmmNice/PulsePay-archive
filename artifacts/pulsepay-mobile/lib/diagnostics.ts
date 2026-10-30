import { API_BASE } from './apiBase';
import { isPinningEnabled } from './appHardening';
import type { ProbeOutcome, ProbeResult } from './diagnosticsLogic';

let pinningResult: { enabled: boolean; reason?: string } | null = null;

export function recordPinningResult(result: { enabled: boolean; reason?: string }): void {
  pinningResult = result;
}

export function lastPinningResult(): { enabled: boolean; reason?: string } | null {
  return pinningResult;
}

export function __resetDiagnosticsForTests(): void {
  pinningResult = null;
}

export const PROBE_TARGETS: readonly { label: string; url: string; isOurs: boolean }[] = [
  { label: 'PulsePay API', url: `${API_BASE}/api/health`, isOurs: true },
  { label: 'PulsePay site', url: API_BASE, isOurs: true },
  { label: 'Internet reference', url: 'https://clients3.google.com/generate_204', isOurs: false },
];

// Long enough for a 2G/3G round trip; a probe that still runs out of time is reported as slow.
const PROBE_TIMEOUT_MS = 15_000;

async function probe(target: { label: string; url: string; isOurs: boolean }): Promise<ProbeResult> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(target.url, {
      method: 'GET',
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

export async function runProbes(): Promise<ProbeResult[]> {
  // Side by side, so a slow network waits for one time limit rather than three in a row.
  return Promise.all(PROBE_TARGETS.map((target) => probe(target)));
}

export interface BuildInfo {
  version: string;
  buildNumber: string;
  apiBase: string;
  pinningConfigured: boolean;
  pinningResult: string;
  platform: string;
  osVersion: string;
  updateChannel: string;
  updateRuntimeVersion: string;
  updateId: string | null;
  bundleCreatedAt: string | null;
  runningEmbeddedBundle: boolean;
  updatesEnabled: boolean;
}

export async function collectBuildInfo(): Promise<BuildInfo> {
  const [{ Platform }, Constants, Updates] = await Promise.all([
    import('react-native'),
    import('expo-constants').then((m) => m.default),
    import('expo-updates').catch(() => null),
  ]);

  const result = lastPinningResult();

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
    bundleCreatedAt: readUpdate(
      () => (Updates?.createdAt ? new Date(Updates.createdAt).toISOString() : null),
      null,
    ),
    runningEmbeddedBundle: readUpdate(() => Updates?.isEmbeddedLaunch === true, false),
    updatesEnabled: readUpdate(() => Updates?.isEnabled === true, false),
  };
}
