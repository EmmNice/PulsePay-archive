/**
 * When Fin is allowed to interrupt somebody, and how often. No database.
 *
 * ## Why this module exists before any rule that could fire
 *
 * PulsePay's notification system has no frequency control of any kind. `notifyUser`
 * deduplicates on an event key, which stops the same event being sent twice and does nothing
 * about volume; there is no per-user cap, no quiet hours, no daily limit. Every existing
 * caller is fine with that because they are reacting to a thing the customer just did — a
 * transfer landed, a card was frozen. One action, one message.
 *
 * Proactive alerts are the opposite shape. The rules evaluate on a timer against a customer
 * who has done nothing, and several can be true at once: over on two budgets, a payment due
 * on Friday, transport spending up by a third. Wired straight through, a customer having a
 * difficult month gets told about it four times in an hour, at whatever time the sweep runs.
 *
 * That is not a helpful assistant, it is the reason people turn notifications off — and once
 * they do, the transaction alerts that genuinely matter go with them. So the budget is set
 * here first, and the rules compete for it.
 *
 * ## The policy
 *
 *   · At most ONE alert per sweep. Not one per rule.
 *   · At most three in a rolling week.
 *   · At least twenty hours between any two.
 *   · Nothing between 21:00 and 08:00 Lagos time, deferred rather than dropped.
 *   · One row per situation, so a budget that stays over for three weeks is mentioned once.
 *
 * Kept free of database and notification imports so every one of those can be tested by
 * calling a function, which is the only way a limit like this is ever verified properly.
 */

/** The most a customer may be told in a rolling week. */
export const MAX_ALERTS_PER_WEEK = 3;

/** The least time between any two alerts. */
export const MIN_HOURS_BETWEEN_ALERTS = 20;

/** Quiet hours in Lagos time, inclusive of the start hour and exclusive of the end. */
export const QUIET_FROM_HOUR = 21;
export const QUIET_UNTIL_HOUR = 8;

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;

/**
 * Alert rules, in the order they win the single slot.
 *
 * Ordered by what a customer would want to hear FIRST if they could only hear one thing, not
 * by how interesting it is to the system:
 *
 *   1. `commitment_unaffordable` — a scheduled payment is about to fail. Acting on this in
 *      time saves a real consequence, and there is a deadline.
 *   2. `budget_over` — a limit they set has been passed. Actionable while the month remains.
 *   3. `goal_reached` — the only good news here, and it earns its place: a customer who hit a
 *      savings target should hear so, and it can only fire once per goal.
 *   4. `budget_approaching` — useful, but a warning about something that has not happened.
 *   5. `category_spike` — an observation. Genuinely interesting and the least urgent thing
 *      in the list, so it only ever sends in a quiet week.
 */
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
  /** Identifies the SITUATION, so it is reported once and not while it persists. */
  dedupeKey: string;
  title: string;
  body: string;
  /** Where tapping it should land. */
  route: string;
}

export interface AlertHistory {
  /** How many alerts this customer has been sent in the last seven days. */
  sentInLastWeek: number;
  /** When the most recent one went out, or null if never. */
  lastSentAt: Date | null;
  /** Situations already reported, as `rule:dedupeKey`. */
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

/**
 * The hour in Lagos, without pulling in a date library.
 *
 * West Africa Time is UTC+1 and observes no daylight saving, which is the one thing that
 * makes this arithmetic safe to do by hand. `finPeriods.ts` relies on the same fact.
 */
export function lagosHour(instant: Date): number {
  return (instant.getUTCHours() + 1) % 24;
}

/**
 * Whether now is inside quiet hours.
 *
 * A financial alert at 03:00 is not urgent enough to wake anybody — none of these rules is
 * about fraud or a security event, which have their own paths and are deliberately not
 * routed through this policy.
 */
export function isQuietHour(instant: Date): boolean {
  const hour = lagosHour(instant);
  return hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR;
}

/**
 * Choose at most one alert to send.
 *
 * Every suppression returns the reason, so a sweep can log why a customer with three true
 * conditions was told nothing — the alternative is a silent system that looks broken.
 */
export function decideAlert(
  candidates: readonly AlertCandidate[],
  history: AlertHistory,
  now: Date = new Date(),
): AlertDecision {
  /*
   * Already-reported situations are filtered before the caps are considered.
   *
   * Otherwise a budget that went over three weeks ago would consume the "too soon" check
   * forever: it is still over, it is still a candidate, and it would block the newer, unsaid
   * thing behind it.
   */
  const fresh = candidates.filter((c) => !history.alreadyReported.has(`${c.rule}:${c.dedupeKey}`));

  if (!fresh.length) {
    return {
      send: null,
      reason: candidates.length ? "already-reported" : "nothing-to-say",
    };
  }

  /*
   * Quiet hours are checked before the caps and deliberately DEFER rather than drop. The
   * situation is still true at 08:00, and the next sweep will find it — dropping it here
   * would mean anything that first becomes true overnight is never mentioned at all.
   */
  if (isQuietHour(now)) return { send: null, reason: "quiet-hours" };

  if (history.sentInLastWeek >= MAX_ALERTS_PER_WEEK) {
    return { send: null, reason: "weekly-cap" };
  }

  if (history.lastSentAt) {
    const hoursSince = (now.getTime() - history.lastSentAt.getTime()) / HOUR_MS;
    if (hoursSince < MIN_HOURS_BETWEEN_ALERTS) return { send: null, reason: "too-soon" };
  }

  // One, by priority. The rest are not queued: if they are still true tomorrow they will be
  // candidates again, and if they are not, they were not worth an interruption.
  const ranked = [...fresh].sort(
    (a, b) => ALERT_PRIORITY.indexOf(a.rule) - ALERT_PRIORITY.indexOf(b.rule),
  );
  return { send: ranked[0]!, reason: "sending" };
}

/** The cutoff for the weekly count, so the caller and this module agree on "a week". */
export function weekAgo(now: Date = new Date()): Date {
  return new Date(now.getTime() - WEEK_MS);
}
