/**
 * What to do about an email that did not send.
 * ─────────────────────────────────────────────────────────────────────────────
 * Pure, so that "a 429 is retried and a missing address is not" is a table of cases
 * rather than something inferred from worker logs during an incident. The same split
 * that `notifications/pushErrors.ts` makes, for the same reason: the interesting bugs
 * in a delivery worker are all classification bugs, and they are invisible unless the
 * classifier can be tested on its own.
 */

import type { SendResult } from "./types.js";

/**
 * How long to wait before each retry.
 *
 * `BACKOFF_MS[n]` is the wait before retry `n + 1`. Five retries: 2m, 10m, 30m, 2h,
 * 8h, then the row is abandoned. Deliberately longer at the front than push's
 * one-minute first step and shorter at the back than its ten-hour last one: a
 * rate-limited mail provider wants breathing room rather than an immediate second
 * attempt, and an email that arrives half a day after the transaction it describes is
 * no longer a notification — it is a confusing artefact. Reaching ~11 hours total
 * still rides out a provider outage measured in hours.
 */
export const EMAIL_BACKOFF_MS: readonly number[] = [
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  8 * 60 * 60_000,
];

/**
 * Total sends before a row is abandoned: one initial attempt plus a retry per backoff
 * step. Derived rather than written down, so adding a step cannot leave it unreachable.
 */
export const EMAIL_MAX_ATTEMPTS = EMAIL_BACKOFF_MS.length + 1;

/**
 * When to try again, or null when the attempt budget is spent.
 *
 * `attempts` is the number of attempts so far INCLUDING the one that just failed, so
 * the wait after the first failure is `EMAIL_BACKOFF_MS[0]` and the index is
 * `attempts - 1`. This off-by-one is exactly the bug that made push's one-minute step
 * unreachable for months — indexing `[attempts]` skips the first entry, because
 * `attempts` is never 0 when a failure has just been recorded.
 */
export function nextEmailAttemptDelayMs(attempts: number): number | null {
  if (attempts < 1) return EMAIL_BACKOFF_MS[0];
  return EMAIL_BACKOFF_MS[attempts - 1] ?? null;
}

/**
 * `sent`      — the provider accepted it. Not proof of delivery.
 * `retry`     — transient or operator-fixable; try again later.
 * `abandon`   — permanently undeliverable. Kept as the record of a customer never told.
 * `blocked`   — the environment guard refused. Terminal, and not a failure.
 */
export type EmailDisposition =
  | { action: "sent" }
  | { action: "retry"; reason: string }
  | { action: "abandon"; reason: string }
  | { action: "blocked"; reason: string };

/**
 * Classify one send attempt.
 *
 * The three judgements worth stating outright, because each is a place where the
 * obvious choice is wrong:
 *
 *  - `no_recipient` is ABANDONED, not retried. An empty address will be just as
 *    empty in eight hours; retrying spends the whole budget proving it.
 *
 *  - `sandbox_blocked` is BLOCKED, not abandoned and not retried. Retrying is
 *    pointless — a sandbox deployment stays a sandbox deployment, so five retries
 *    only fill the log — and marking it `abandoned` would corrupt the one signal
 *    `abandoned` carries, which is "a real customer was never told". On a developer
 *    machine that would be every row.
 *
 *  - `not_configured` and `unsupported_provider` ARE retried. They look permanent
 *    and are not: both mean an operator has a variable wrong, and the whole reason
 *    for a durable queue is that mail queued during the misconfiguration should go
 *    out once it is fixed rather than being lost by the deploy that fixes it.
 */
export function dispositionForSend(result: SendResult): EmailDisposition {
  if (result.ok) return { action: "sent" };

  switch (result.skipped) {
    case "no_recipient":
      return { action: "abandon", reason: "no recipient" };
    case "sandbox_blocked":
      return { action: "blocked", reason: result.error ?? "sandbox blocked" };
    case "not_configured":
      return { action: "retry", reason: "provider not configured" };
    case "unsupported_provider":
      return { action: "retry", reason: result.error ?? "unsupported provider" };
    default:
      return { action: "retry", reason: result.error ?? "provider reported failure" };
  }
}

/**
 * How long a claimed row may sit in `sending` before a later pass reclaims it.
 *
 * A row is claimed and its attempt counted BEFORE the provider is called, so a
 * process killed mid-send — every Railway deploy, for anything in flight — leaves it
 * stranded in `sending` forever without this.
 *
 * Fifteen minutes, not one: the window has to comfortably exceed the longest a single
 * send can take, because reclaiming a row whose provider call was actually about to
 * succeed is how a customer receives the same alert twice. The reclaim is also
 * bounded by the attempt budget, so a row that somehow strands repeatedly is
 * abandoned rather than retried forever.
 */
export const EMAIL_CLAIM_STALE_MS = 15 * 60_000;

/** Rows claimed per worker pass. Bounded so one pass cannot outlive its cron interval. */
export const EMAIL_OUTBOX_BATCH_SIZE = 100;

/**
 * How long a delivered row is kept before housekeeping drops it.
 *
 * Abandoned and blocked rows are NOT pruned by this. An abandoned row is the record
 * of a notification a customer never received, which is precisely what someone will
 * ask about weeks later.
 */
export const EMAIL_SENT_RETENTION_MS = 30 * 24 * 60 * 60_000;
