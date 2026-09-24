export const MAX_ALERTS_PER_WEEK = 3;

export const MIN_HOURS_BETWEEN_ALERTS = 20;

export const QUIET_FROM_HOUR = 21;
export const QUIET_UNTIL_HOUR = 8;

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;

export const ALERT_PRIORITY = [
  "commitment_unaffordable",
  "budget_over",
  "goal_reached",
  "budget_approaching",
  "category_spike",
] as const;

export type AlertRule = (typeof ALERT_PRIORITY)[number];

export interface AlertCandidate {
  rule: AlertRule;
  dedupeKey: string;
  title: string;
  body: string;
  route: string;
}

export interface AlertHistory {
  sentInLastWeek: number;
  lastSentAt: Date | null;
  alreadyReported: ReadonlySet<string>;
}

export type SuppressionReason =
  | "nothing-to-say"
  | "quiet-hours"
  | "weekly-cap"
  | "too-soon"
  | "already-reported";

export interface AlertDecision {
  send: AlertCandidate | null;
  reason: SuppressionReason | "sending";
}

export function lagosHour(instant: Date): number {
  return (instant.getUTCHours() + 1) % 24;
}

export function isQuietHour(instant: Date): boolean {
  const hour = lagosHour(instant);
  return hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR;
}

export function decideAlert(
  candidates: readonly AlertCandidate[],
  history: AlertHistory,
  now: Date = new Date(),
): AlertDecision {
  const fresh = candidates.filter((c) => !history.alreadyReported.has(`${c.rule}:${c.dedupeKey}`));

  if (!fresh.length) {
    return {
      send: null,
      reason: candidates.length ? "already-reported" : "nothing-to-say",
    };
  }

  if (isQuietHour(now)) return { send: null, reason: "quiet-hours" };

  if (history.sentInLastWeek >= MAX_ALERTS_PER_WEEK) {
    return { send: null, reason: "weekly-cap" };
  }

  if (history.lastSentAt) {
    const hoursSince = (now.getTime() - history.lastSentAt.getTime()) / HOUR_MS;
    if (hoursSince < MIN_HOURS_BETWEEN_ALERTS) return { send: null, reason: "too-soon" };
  }

  const ranked = [...fresh].sort(
    (a, b) => ALERT_PRIORITY.indexOf(a.rule) - ALERT_PRIORITY.indexOf(b.rule),
  );
  return { send: ranked[0]!, reason: "sending" };
}

export function weekAgo(now: Date = new Date()): Date {
  return new Date(now.getTime() - WEEK_MS);
}
