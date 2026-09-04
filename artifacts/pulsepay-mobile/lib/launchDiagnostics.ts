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

/**
 * Launch failures that have NOT been accepted by the server yet.
 *
 * ## Why a queue, and not just a report
 *
 * The original design reported a leftover breadcrumb with a fire-and-forget `fetch` and then
 * immediately overwrote the breadcrumb. That works for a one-off failure on a device that
 * launches fine afterwards. It cannot work for the case it matters most in.
 *
 * If the app fails on EVERY launch, the run that would report failure N is run N+1 — which
 * also dies, before an unawaited `fetch` resolves. The report never leaves the device, and
 * the breadcrumb that was the evidence has already been replaced. The result is that a
 * comprehensively broken build produces **zero** reports, and zero reports reads exactly like
 * "the crash happened too early to record anything".
 *
 * That is not a hypothetical. An Android launch crash was diagnosed as occurring during JS
 * module evaluation on the strength of no breadcrumb having arrived, when the absence was
 * fully explained by this mechanism and said nothing at all about depth.
 *
 * So a failure now goes into this queue and is removed only once `deliverClientError`
 * confirms the server took it. The queue survives the crash, and the first launch that
 * actually completes drains it — in practice the rollback to the embedded bundle, which is
 * the one thing a person does after a bad update. The stage of every failed launch is then
 * on the server, after the fact, without anyone having to publish another update to find out.
 */
const PENDING_KEY = 'pulsepay_launch_failures_pending';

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
    previous = null;
  }

  if (previous && shouldReportFailure(previous)) {
    /*
     * Enqueued BEFORE any delivery is attempted, and persisted before this function returns.
     * The ordering is the point: `beginLaunchDiagnostics` overwrites the breadcrumb the
     * moment this resolves, so if the failure were not already durable somewhere else it
     * would be destroyed by the run that was supposed to report it.
     */
    await enqueuePendingFailure(store, previous);
  }

  /*
   * Drain whatever is queued, including failures from earlier launches that never got a
   * report out. Not awaited — `beginLaunchDiagnostics` is `void`ed from an effect — so a slow
   * network delays nothing on screen, and `flushPendingFailures` makes a second concurrent
   * caller join this drain rather than duplicate it.
   */
  void flushPendingFailures();

  return previous && shouldReportFailure(previous) ? previous : null;
}

/** Read the undelivered queue. Any failure here yields an empty queue, never a throw. */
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
    /* Cannot record it durably. Nothing further to try, and the launch must not break. */
  }
}

/**
 * The drain currently in flight, so two of them cannot run at once.
 *
 * Not defensive tidiness — without it the queue delivers duplicates. `flushPendingFailures`
 * reads the queue, awaits a network round trip per entry, and only then rewrites the queue.
 * Two overlapping drains therefore both read the same entries and both POST them, and the
 * second rewrite undoes the first. There are already two callers close together on the launch
 * path: the drain fired from `reportPreviousLaunchIfFailed`, and any later call. Found by a
 * test asserting one report and receiving two.
 */
let flushing: Promise<void> | null = null;

/**
 * Try to deliver every queued launch failure, removing only the ones the server accepted.
 *
 * Rewrites the queue once at the end rather than per entry: a write per report would be
 * several storage round trips on the launch path, and a crash midway through leaves the
 * queue exactly as it was, which is the safe direction.
 *
 * Concurrent callers share the in-flight drain rather than starting a second one.
 */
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
        /*
         * A synthesised Error, not a caught one. The reporter reads `.message` and `.stack`,
         * and the stack of an Error constructed here would describe this reporting code
         * rather than the failure — actively misleading. The message carries the whole
         * diagnosis, and the `launch_failed` kind tells the reader not to expect a stack.
         */
        error: new Error(describeFailedLaunch(failure, now)),
        route: `launch:${failure.stage}`,
      });
      if (!delivered) undelivered.push(failure);
    }

    if (undelivered.length === pending.length) return; // Nothing got through; leave it alone.
    if (undelivered.length === 0) await store.removeItem(PENDING_KEY);
    else await store.setItem(PENDING_KEY, JSON.stringify(undelivered));
  } catch {
    /* The queue is unchanged and will be retried on the next launch. */
  }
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
 * Start launch diagnostics: queue a failed previous launch, then record `js_loaded`.
 *
 * Safe to call more than once — a remount or a fast refresh re-enters it — because the
 * second call finds no leftover breadcrumb to report and simply rewrites the stage.
 *
 * ## Why this cannot just assign `js_loaded`
 *
 * It used to, and that was a real defect. This function awaits a storage read; the other two
 * recorders do not await anything. `recordLaunchStage('fonts_ready')` fires from `_layout`'s
 * font effect and `recordLaunchStage('pinning_started')` from `DeviceIntegrityGate`'s mount
 * effect, and both can land while the read above is still in flight. The unconditional
 * assignment then moved the breadcrumb BACKWARDS to `js_loaded` and persisted it — so a
 * launch that died at the integrity gate could be recorded, and reported, as having stopped
 * before React rendered anything.
 *
 * `startedBreadcrumb` applies the new failure count while keeping whatever stage has already
 * been reached, so the count is fresh and the progress is not lost.
 */
export async function beginLaunchDiagnostics(): Promise<void> {
  try {
    const previous = await reportPreviousLaunchIfFailed();
    current = startedBreadcrumb(current, failureCountForNewLaunch(previous), Date.now());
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
 * Record a stage and WAIT for it to be durable before returning.
 *
 * ## Why this exists, and why fire-and-forget was not good enough
 *
 * `recordLaunchStage` above returns immediately and lets the storage write happen whenever the
 * event loop gets to it. That is right for most of the launch path — no frame should wait on a
 * diagnostic — but it makes the breadcrumb **imprecise in exactly the region where precision is
 * the whole point.**
 *
 * A real crash report from the field read `stopped at stage "pinning_started"`. Read literally,
 * that meant the certificate-pinning call was entered and never returned. But pinning is
 * disabled in this build (`EXPO_PUBLIC_SSL_PINNING` is unset, verified against the EAS
 * environment), so `initializeAppTransportSecurity` returns on its first line and cannot hang.
 * The two facts contradict each other.
 *
 * The resolution is that the stored stage LAGS. `pinning_settled` and `integrity_checked` were
 * very likely reached, and their writes were still queued when the process died — so the
 * furthest DURABLE stage was `pinning_started` while the furthest REACHED stage was later. A
 * breadcrumb that under-reports progress points an investigation at the wrong call, which is the
 * same failure the monotonic fix addressed from the other direction.
 *
 * On this path the trade reverses: a few milliseconds of launch time is worth far less than
 * knowing which native call killed the process. So the writes inside `DeviceIntegrityGate` are
 * awaited, and only those.
 *
 * Never throws, for the same reason as everything else here.
 */
export async function recordLaunchStageDurable(stage: LaunchStage): Promise<void> {
  try {
    current = nextBreadcrumb(current, stage, Date.now());
    const store = await storage();
    await store?.setItem(BREADCRUMB_KEY, JSON.stringify(current));
  } catch {
    /* A diagnostic that cannot write is a diagnostic we lose, not a launch we break. */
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
  flushing = null;
}

/** Test seam — lets a test drive the queue drain without waiting on a launch. */
export async function __flushPendingFailuresForTests(): Promise<void> {
  await flushPendingFailures();
}

/** Test seam — the storage keys, so a test cannot assert against a stale literal. */
export const __LAUNCH_DIAGNOSTIC_KEYS = {
  breadcrumb: BREADCRUMB_KEY,
  pending: PENDING_KEY,
} as const;

/** Test seam — lets a test assert what would be persisted without a native module. */
export function __currentBreadcrumbForTests(): LaunchBreadcrumb | null {
  return current;
}
