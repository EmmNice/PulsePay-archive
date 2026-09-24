import { deliverClientError } from './clientErrorReport';
import {
  type LaunchBreadcrumb,
  type LaunchStage,
  appendPendingFailure,
  describeFailedLaunch,
  failureCountForNewLaunch,
  nextBreadcrumb,
  parseBreadcrumb,
  parsePendingFailures,
  shouldReportFailure,
  startedBreadcrumb,
} from './launchDiagnosticsLogic';

const BREADCRUMB_KEY = 'pulsepay_launch_breadcrumb';

const PENDING_KEY = 'pulsepay_launch_failures_pending';

let current: LaunchBreadcrumb | null = null;

let storagePromise: Promise<{
  getItem(k: string): Promise<string | null>;
  setItem(k: string, v: string): Promise<void>;
  removeItem(k: string): Promise<void>;
} | null> | null = null;

function storage() {
  if (!storagePromise) {
    storagePromise = import('@react-native-async-storage/async-storage')
      .then((m) => m.default)
      .catch(() => null);
  }
  return storagePromise;
}

async function reportPreviousLaunchIfFailed(): Promise<LaunchBreadcrumb | null> {
  const store = await storage();
  if (!store) return null;

  let previous: LaunchBreadcrumb | null = null;
  try {
    const raw = await store.getItem(BREADCRUMB_KEY);
    previous = raw ? parseBreadcrumb(JSON.parse(raw)) : null;
  } catch {
    previous = null;
  }

  if (previous && shouldReportFailure(previous)) {
    await enqueuePendingFailure(store, previous);
  }

  void flushPendingFailures();

  return previous && shouldReportFailure(previous) ? previous : null;
}

async function readPending(store: {
  getItem(k: string): Promise<string | null>;
}): Promise<LaunchBreadcrumb[]> {
  try {
    const raw = await store.getItem(PENDING_KEY);
    return raw ? parsePendingFailures(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

async function enqueuePendingFailure(
  store: { getItem(k: string): Promise<string | null>; setItem(k: string, v: string): Promise<void> },
  failure: LaunchBreadcrumb,
): Promise<void> {
  try {
    const next = appendPendingFailure(await readPending(store), failure);
    await store.setItem(PENDING_KEY, JSON.stringify(next));
  } catch {
  }
}

let flushing: Promise<void> | null = null;

function flushPendingFailures(): Promise<void> {
  if (flushing) return flushing;
  flushing = drainPendingFailures().finally(() => {
    flushing = null;
  });
  return flushing;
}

async function drainPendingFailures(): Promise<void> {
  try {
    const store = await storage();
    if (!store) return;

    const pending = await readPending(store);
    if (pending.length === 0) return;

    const now = Date.now();
    const undelivered: LaunchBreadcrumb[] = [];
    for (const failure of pending) {
      const delivered = await deliverClientError({
        kind: 'launch_failed',
        error: new Error(describeFailedLaunch(failure, now)),
        route: `launch:${failure.stage}`,
      });
      if (!delivered) undelivered.push(failure);
    }

    if (undelivered.length === pending.length) return;
    if (undelivered.length === 0) await store.removeItem(PENDING_KEY);
    else await store.setItem(PENDING_KEY, JSON.stringify(undelivered));
  } catch {
  }
}

function persist(breadcrumb: LaunchBreadcrumb): void {
  void (async () => {
    try {
      const store = await storage();
      await store?.setItem(BREADCRUMB_KEY, JSON.stringify(breadcrumb));
    } catch {
    }
  })();
}

export async function beginLaunchDiagnostics(): Promise<void> {
  try {
    const previous = await reportPreviousLaunchIfFailed();
    current = startedBreadcrumb(current, failureCountForNewLaunch(previous), Date.now());
    persist(current);
  } catch {
  }
}

export function recordLaunchStage(stage: LaunchStage): void {
  try {
    current = nextBreadcrumb(current, stage, Date.now());
    persist(current);
  } catch {
  }
}

export async function recordLaunchStageDurable(stage: LaunchStage): Promise<void> {
  try {
    current = nextBreadcrumb(current, stage, Date.now());
    const store = await storage();
    await store?.setItem(BREADCRUMB_KEY, JSON.stringify(current));
  } catch {
  }
}

export function completeLaunchDiagnostics(): void {
  current = null;
  void (async () => {
    try {
      const store = await storage();
      await store?.removeItem(BREADCRUMB_KEY);
    } catch {
    }
  })();
}

export function __resetLaunchDiagnosticsForTests(): void {
  current = null;
  storagePromise = null;
  flushing = null;
}

export async function __flushPendingFailuresForTests(): Promise<void> {
  await flushPendingFailures();
}

export const __LAUNCH_DIAGNOSTIC_KEYS = {
  breadcrumb: BREADCRUMB_KEY,
  pending: PENDING_KEY,
} as const;

export function __currentBreadcrumbForTests(): LaunchBreadcrumb | null {
  return current;
}
