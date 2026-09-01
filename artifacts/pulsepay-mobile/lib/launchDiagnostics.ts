/**
 * lib/launchDiagnostics.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * The storage and reporting shell around `launchDiagnosticsLogic.ts`.
 *
 * See that module for WHY this exists. In short: the error boundary can only report crashes
 * that throw inside React, and none of the ways a mobile app fails to launch do that. A
 * native module that faults takes the JS context with it; a native promise that never
 * settles throws nothing at all; and a certificate-pinning misconfiguration breaks the
 * very request a report would travel on. This module leaves a breadcrumb during launch and
 * reports a leftover one on the NEXT launch, which is the only run still alive to do it.
 *
 * ## Rules this module follows, because it runs on the launch path
 *
 *   - Nothing it does can throw into a caller. Every entry point swallows its own errors.
 *     Diagnostics that break the thing they are diagnosing are worse than none.
 *   - Nothing it does is awaited by rendering. `recordLaunchStage` is fire-and-forget.
 *   - `@react-native-async-storage/async-storage` is imported DYNAMICALLY, like
 *     `lib/notifications.ts` does with `expo-notifications`: a static import would pull a
 *     native module into every module that transitively imports this one, including in the
 *     test runner, which cannot load it.
 *
 * ## Why AsyncStorage rather than SecureStore
 *
 * There is nothing secret in a stage name, and `expo-secure-store` reaches the Keystore /
 * Keychain — the exact subsystem a launch failure might be about. Using it here would risk
 * the diagnostic failing for the same reason as the launch it is trying to explain.
 */

import { reportClientError } from './clientErrorReport';
import {
  type LaunchBreadcrumb,
  type LaunchStage,
  describeFailedLaunch,
  failureCountForNewLaunch,
  nextBreadcrumb,
  parseBreadcrumb,
  shouldReportFailure,
} from './launchDiagnosticsLogic';

const BREADCRUMB_KEY = 'pulsepay_launch_breadcrumb';

/**
 * The breadcrumb for the launch currently in progress, held in memory.
 *
 * Kept here so `recordLaunchStage` does not have to read storage before every write — six
 * reads and six writes on the launch path would be a measurable cost for a diagnostic.
 * Storage is the durable copy for the NEXT process; this is the working copy for this one.
 */
let current: LaunchBreadcrumb | null = null;

/** Resolved once, so a failed dynamic import is not retried on every stage. */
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

/**
 * Read the breadcrumb left by the previous launch, and report it if that launch never
 * finished. Call once, as early as possible.
 *
 * Returns the previous breadcrumb when one was reported, or `null`. The return value exists
 * for tests and for logging; callers on the launch path should ignore it.
 *
 * Ordering note: this reads storage BEFORE `recordLaunchStage` overwrites it, so it must be
 * awaited before the first stage is recorded — or the evidence is destroyed by the run that
 * was supposed to report it. `beginLaunchDiagnostics` below enforces that ordering so no
 * caller has to remember it.
 */
async function reportPreviousLaunchIfFailed(): Promise<LaunchBreadcrumb | null> {
  const store = await storage();
  if (!store) return null;

  let previous: LaunchBreadcrumb | null = null;
  try {
    const raw = await store.getItem(BREADCRUMB_KEY);
    previous = raw ? parseBreadcrumb(JSON.parse(raw)) : null;
  } catch {
    /*
     * Unreadable or unparseable. Treated as "no breadcrumb" rather than as a failure to
     * report: a corrupt value tells us nothing about the previous launch, and guessing
     * would put a fabricated stage name in front of an operator.
     */
    return null;
  }

  if (!shouldReportFailure(previous) || !previous) return null;

  reportClientError({
    kind: 'launch_failed',
    /*
     * A synthesised Error, not a caught one. `reportClientError` reads `.message` and
     * `.stack`, and the stack of an Error constructed here would describe this reporting
     * code rather than the failure — actively misleading. The message carries the whole
     * diagnosis, and the `launch_failed` kind tells the reader not to expect a stack.
     */
    error: new Error(describeFailedLaunch(previous, Date.now())),
    route: `launch:${previous.stage}`,
  });

  return previous;
}

/**
 * Persist the current breadcrumb. Fire-and-forget; failures are ignored.
 */
function persist(breadcrumb: LaunchBreadcrumb): void {
  void (async () => {
    try {
      const store = await storage();
      await store?.setItem(BREADCRUMB_KEY, JSON.stringify(breadcrumb));
    } catch {
      /* A diagnostic that cannot write is a diagnostic we lose, not a launch we break. */
    }
  })();
}

/**
 * Start launch diagnostics: report a failed previous launch, then record `js_loaded`.
 *
 * Safe to call more than once — a remount or a fast refresh re-enters it — because the
 * second call finds no leftover breadcrumb to report and simply rewrites the stage.
 */
export async function beginLaunchDiagnostics(): Promise<void> {
  try {
    const previous = await reportPreviousLaunchIfFailed();
    current = {
      stage: 'js_loaded',
      at: Date.now(),
      consecutiveFailures: failureCountForNewLaunch(previous),
    };
    persist(current);
  } catch {
    /* Never allowed to affect the launch it is observing. */
  }
}

/**
 * Record that launch has reached `stage`.
 *
 * Synchronous and fire-and-forget by design: this is called from render paths and effects
 * during launch, and no frame should wait on a diagnostic write.
 */
export function recordLaunchStage(stage: LaunchStage): void {
  try {
    current = nextBreadcrumb(current, stage, Date.now());
    persist(current);
  } catch {
    /* As above. */
  }
}

/**
 * Launch succeeded — a real screen is on the display. Clears the breadcrumb so the next
 * launch has nothing to report.
 *
 * The in-memory copy is cleared first and unconditionally, so a failed `removeItem` cannot
 * leave this process believing it is still mid-launch.
 */
export function completeLaunchDiagnostics(): void {
  current = null;
  void (async () => {
    try {
      const store = await storage();
      await store?.removeItem(BREADCRUMB_KEY);
    } catch {
      /*
       * The breadcrumb survives to the next launch and is reported as a failure that did
       * not happen. `shouldReportFailure` limits the damage: a breadcrumb that reached
       * `first_screen` is never reported, and this function is only called from there.
       */
    }
  })();
}

/** Test seam — module state would otherwise leak between cases. */
export function __resetLaunchDiagnosticsForTests(): void {
  current = null;
  storagePromise = null;
}

/** Test seam — lets a test assert what would be persisted without a native module. */
export function __currentBreadcrumbForTests(): LaunchBreadcrumb | null {
  return current;
}
