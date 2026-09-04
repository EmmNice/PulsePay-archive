/**
 * lib/launchDiagnosticsLogic.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Deciding whether the PREVIOUS launch of the app died, and what to say about it.
 *
 * ## The problem this solves
 *
 * The app reports caught crashes to `POST /api/client-error`. That covers everything the
 * error boundary can see, which is a lot — and it covers none of the ways a mobile app
 * actually fails to start:
 *
 *   - A native module faults. The process dies; there is no JS left to report anything.
 *   - A native promise never settles. Nothing throws, so there is nothing to catch; the
 *     app renders its pre-render placeholder forever and looks frozen.
 *   - Certificate pinning is misconfigured. The report is itself an HTTPS request to the
 *     pinned host, so the one thing that would explain the failure cannot be delivered.
 *
 * All three look identical from the outside — "the app crashes" — and all three leave no
 * trace on the server. A build was shipped that failed on launch and the only evidence
 * available was a person saying so.
 *
 * ## The mechanism
 *
 * Launch writes a breadcrumb naming the stage it has reached, and clears it once the app is
 * genuinely running. A breadcrumb still present at the NEXT launch therefore means the
 * previous one never finished, and the stage recorded in it is how far it got. The report is
 * sent by the run AFTER the failure, which is the only run still alive to send it.
 *
 * This does not catch anything: it observes an absence. That is why it can see failures no
 * error boundary can.
 *
 * ## Why the logic is separated from the storage
 *
 * Same convention as `lockPolicy.ts` / `appLock.ts` and `notificationsLogic.ts` /
 * `notifications.ts`: the decisions live in a module with no React Native imports so the
 * test runner can execute them, and the module that touches AsyncStorage and `fetch` is a
 * thin shell over these functions.
 */

/**
 * The stages of a launch, in the order they are reached.
 *
 * Ordered, and the order is load-bearing: the stage recorded in a breadcrumb is the
 * diagnosis, so these names need to correspond to distinct, identifiable pieces of work.
 * "It stopped at `pinning_started`" names a suspect; "it stopped somewhere" does not.
 */
export const LAUNCH_STAGES = [
  /** The JS bundle evaluated and the root component began rendering. */
  'js_loaded',
  /** Fonts resolved, so `RootLayout` is past its `useFonts` gate. */
  'fonts_ready',
  /** About to call into the SSL pinning native module. */
  'pinning_started',
  /** The pinning call returned, timed out, or failed — in every case it is behind us. */
  'pinning_settled',
  /** The root/jailbreak check completed, so `DeviceIntegrityGate` will render children. */
  'integrity_checked',
  /** A real screen has been committed. Launch succeeded; the breadcrumb is cleared here. */
  'first_screen',
] as const;

export type LaunchStage = (typeof LAUNCH_STAGES)[number];

/** Position of a stage in the launch, or -1 for a name we do not recognise. */
export function stageIndex(stage: string): number {
  return (LAUNCH_STAGES as readonly string[]).indexOf(stage);
}

/**
 * The breadcrumb as persisted. Deliberately small and boring: it is written on the launch
 * path, so it must not become a reason the app is slow to start.
 */
export interface LaunchBreadcrumb {
  /** The furthest stage reached. */
  stage: LaunchStage;
  /** `Date.now()` when that stage was recorded. */
  at: number;
  /**
   * How many consecutive launches have failed.
   *
   * Carried forward rather than recomputed so a repeating failure is visible as a count in
   * one report instead of as a pile of identical reports nobody correlates.
   */
  consecutiveFailures: number;
}

/** Narrow an unknown parsed value to a breadcrumb, rejecting anything malformed. */
export function parseBreadcrumb(raw: unknown): LaunchBreadcrumb | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const b = raw as Record<string, unknown>;
  if (typeof b.stage !== 'string' || stageIndex(b.stage) < 0) return null;
  const at = typeof b.at === 'number' && Number.isFinite(b.at) ? b.at : 0;
  const failures =
    typeof b.consecutiveFailures === 'number' && Number.isFinite(b.consecutiveFailures)
      ? Math.max(0, Math.floor(b.consecutiveFailures))
      : 0;
  return { stage: b.stage as LaunchStage, at, consecutiveFailures: failures };
}

/**
 * Should a leftover breadcrumb be reported as a failed launch?
 *
 * `false` for a breadcrumb that reached `first_screen`, because that is a launch which
 * SUCCEEDED and whose cleanup did not complete — the app was killed a moment later, or the
 * delete lost a race with a background transition. Reporting those would bury the real
 * failures under noise from ordinary use.
 *
 * Everything earlier is reported. A customer CAN force-quit during the few hundred
 * milliseconds before the first screen and produce a false positive, and that is the right
 * way round: a spurious report costs one row and is obvious from the stage distribution,
 * whereas suppressing genuine launch deaths returns us to having no evidence at all.
 */
export function shouldReportFailure(previous: LaunchBreadcrumb | null): boolean {
  if (!previous) return false;
  return stageIndex(previous.stage) < stageIndex('first_screen');
}

/**
 * The one line an operator reads.
 *
 * Names the stage, and says plainly that there is no stack — a `launch_failed` report with
 * no stack is not a truncated `render` report, and whoever reads it should not go looking
 * for one.
 */
export function describeFailedLaunch(previous: LaunchBreadcrumb, now: number): string {
  const agoMs = Math.max(0, now - previous.at);
  const agoText =
    previous.at === 0
      ? 'unknown time'
      : agoMs < 60_000
        ? `${Math.round(agoMs / 1000)}s ago`
        : agoMs < 3_600_000
          ? `${Math.round(agoMs / 60_000)}m ago`
          : `${Math.round(agoMs / 3_600_000)}h ago`;
  const attempt =
    previous.consecutiveFailures > 0
      ? ` (${previous.consecutiveFailures + 1} consecutive failed launches)`
      : '';
  return (
    `Previous launch stopped at stage "${previous.stage}" ${agoText}${attempt}. ` +
    `No exception was caught — the process died or a native call never returned, ` +
    `so there is no stack trace.`
  );
}

/**
 * The breadcrumb to persist when a launch reaches `stage`, given what was there before.
 *
 * ## Monotonic, because `stage` is documented as "the furthest stage reached"
 *
 * It was not enforced, and the gap mattered. `beginLaunchDiagnostics` awaits a storage read
 * and only then writes `js_loaded`, while `fonts_ready` (from `_layout`'s font effect) and
 * `pinning_started` (from `DeviceIntegrityGate`'s mount effect) are recorded synchronously
 * and can both land during that await. The late write then moved the breadcrumb BACKWARDS
 * and persisted it, so a launch that reached the integrity gate could be recorded as having
 * stopped at `js_loaded`.
 *
 * A stage that under-reports how far the launch got is worse than no stage at all: it points
 * an investigation at module evaluation for a crash that happened well after it. Going
 * backwards is now impossible — a later record wins, an earlier one is ignored.
 */
export function nextBreadcrumb(
  previous: LaunchBreadcrumb | null,
  stage: LaunchStage,
  now: number,
): LaunchBreadcrumb {
  /*
   * The failure count belongs to the RUN, not to the stage: it is established once when a
   * launch starts (by observing a leftover breadcrumb) and then carried through every
   * subsequent stage of that same launch. Recomputing it per stage would count one failed
   * launch once per stage the next launch happens to reach.
   */
  const consecutiveFailures = previous?.consecutiveFailures ?? 0;
  if (previous && stageIndex(stage) <= stageIndex(previous.stage)) {
    // Already at or beyond this stage. Keep the furthest one, and keep ITS timestamp — `at`
    // means "when the recorded stage was reached", so refreshing it here would date the
    // further stage to the moment of an earlier, out-of-order write.
    return previous;
  }
  return { stage, at: now, consecutiveFailures };
}

/**
 * The breadcrumb for a launch that has just started, preserving any stage already recorded.
 *
 * `beginLaunchDiagnostics` cannot simply write `js_loaded`: by the time its storage read has
 * resolved, later stages may already have been recorded by effects that do not await
 * anything. It needs to apply the new failure count — which only it knows, having just read
 * the previous breadcrumb — WITHOUT discarding progress. Hence a separate function rather
 * than a `nextBreadcrumb(null, 'js_loaded')` call, which would have no previous to preserve.
 */
export function startedBreadcrumb(
  existing: LaunchBreadcrumb | null,
  consecutiveFailures: number,
  now: number,
): LaunchBreadcrumb {
  if (existing && stageIndex(existing.stage) > stageIndex('js_loaded')) {
    return { ...existing, consecutiveFailures };
  }
  return { stage: 'js_loaded', at: now, consecutiveFailures };
}

/**
 * How many undelivered launch failures may be held on the device.
 *
 * Small on purpose. The queue exists so a repeating launch crash is still reportable once
 * some launch survives, and five consecutive failures already establish that beyond doubt;
 * a sixth adds a row and no information. Bounded storage on the launch path is also the
 * whole reason this can be written without a size check on every start.
 */
export const MAX_PENDING_LAUNCH_FAILURES = 5;

/**
 * Add a failed launch to the undelivered queue, keeping the OLDEST entries.
 *
 * Oldest rather than newest, which is the opposite of most bounded buffers and is deliberate:
 * the first failure after a change is the diagnostic one. Once a device is failing every
 * launch, entry six is a copy of entry five, whereas entry one is the only record of what the
 * app was doing when it first broke.
 */
export function appendPendingFailure(
  pending: readonly LaunchBreadcrumb[],
  failure: LaunchBreadcrumb,
): LaunchBreadcrumb[] {
  if (pending.length >= MAX_PENDING_LAUNCH_FAILURES) return [...pending];
  return [...pending, failure];
}

/** Narrow an unknown parsed value to a queue of breadcrumbs, dropping malformed entries. */
export function parsePendingFailures(raw: unknown): LaunchBreadcrumb[] {
  if (!Array.isArray(raw)) return [];
  const out: LaunchBreadcrumb[] = [];
  for (const entry of raw) {
    const parsed = parseBreadcrumb(entry);
    // A malformed entry is dropped, not treated as a corrupt queue. One bad row must not
    // discard the others — they are the only evidence that exists.
    if (parsed) out.push(parsed);
    if (out.length >= MAX_PENDING_LAUNCH_FAILURES) break;
  }
  return out;
}

/**
 * The failure count a newly-started launch should carry.
 *
 * Incremented when the previous launch left a reportable breadcrumb, reset otherwise —
 * so the number means "how many times in a row has this failed", not "how many times ever".
 */
export function failureCountForNewLaunch(previous: LaunchBreadcrumb | null): number {
  if (!shouldReportFailure(previous)) return 0;
  return (previous?.consecutiveFailures ?? 0) + 1;
}
