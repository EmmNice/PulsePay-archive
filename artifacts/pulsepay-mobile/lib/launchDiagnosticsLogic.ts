export const LAUNCH_STAGES = [
  'js_loaded',
  'fonts_ready',
  'pinning_started',
  'pinning_settled',
  'integrity_checked',
  'first_screen',
] as const;

export type LaunchStage = (typeof LAUNCH_STAGES)[number];

export function stageIndex(stage: string): number {
  return (LAUNCH_STAGES as readonly string[]).indexOf(stage);
}

export interface LaunchBreadcrumb {
  stage: LaunchStage;
  at: number;
  consecutiveFailures: number;
}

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

export function shouldReportFailure(previous: LaunchBreadcrumb | null): boolean {
  if (!previous) return false;
  return stageIndex(previous.stage) < stageIndex('first_screen');
}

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

export function nextBreadcrumb(
  previous: LaunchBreadcrumb | null,
  stage: LaunchStage,
  now: number,
): LaunchBreadcrumb {
  const consecutiveFailures = previous?.consecutiveFailures ?? 0;
  if (previous && stageIndex(stage) <= stageIndex(previous.stage)) {
    return previous;
  }
  return { stage, at: now, consecutiveFailures };
}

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

export const MAX_PENDING_LAUNCH_FAILURES = 5;

export function appendPendingFailure(
  pending: readonly LaunchBreadcrumb[],
  failure: LaunchBreadcrumb,
): LaunchBreadcrumb[] {
  if (pending.length >= MAX_PENDING_LAUNCH_FAILURES) return [...pending];
  return [...pending, failure];
}

export function parsePendingFailures(raw: unknown): LaunchBreadcrumb[] {
  if (!Array.isArray(raw)) return [];
  const out: LaunchBreadcrumb[] = [];
  for (const entry of raw) {
    const parsed = parseBreadcrumb(entry);
    if (parsed) out.push(parsed);
    if (out.length >= MAX_PENDING_LAUNCH_FAILURES) break;
  }
  return out;
}

export function failureCountForNewLaunch(previous: LaunchBreadcrumb | null): number {
  if (!shouldReportFailure(previous)) return 0;
  return (previous?.consecutiveFailures ?? 0) + 1;
}
