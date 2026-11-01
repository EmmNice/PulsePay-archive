/**
 * Tier 2 and Tier 3 upgrade reconciliation.
 *
 * `POST /api/kyc/nin` submits a 9PSB §6a `wallet_upgrade` and sets
 * `users.identityStatus = 'PENDING'`, which locks the milestone so a second upgrade
 * cannot be sent. Without this poll, only the `account_upgrade` webhook clears it, so a
 * lost webhook leaves the customer on "Under review" indefinitely.
 *
 *   1. Outcomes go through `classifyUpgradeStatus` and `applyAccountUpgrade`, the same
 *      functions the webhook uses. This module does not decide outcomes itself.
 *   2. The outcome is read from `data.message`, not `data.status`, which reads
 *      "Successful" while the upgrade is still pending. See PsbInboundWebhook.confirm().
 *   3. A pending answer changes nothing, and the pass is idempotent.
 *   4. Batches are capped and calls are sequential, because they share 9PSB's rate
 *      limit with live transfers.
 */

import { sql } from "drizzle-orm";
import { db } from "./db";
import * as psbWaas from "./psb-waas";
import {
  applyAccountUpgrade,
  classifyUpgradeStatus,
} from "./webhooks/handleInboundWebhook";
import { logSecurityEvent } from "./securityTelemetry";

const TAG = "[KycUpgradeReconcile]";

/**
 * How long an upgrade must have been pending before it is polled.
 *
 * 9PSB retry a webhook 5 times, so 30 minutes gives the webhook path time to finish
 * before we spend a billable status call.
 */
const MIN_PENDING_AGE_MS = 30 * 60_000;

/**
 * Most upgrades reconciled per pass. Each is a billable `upgrade_status` call on the
 * same 9PSB rate limit as transfers, so a backlog drains across passes.
 */
const MAX_PER_PASS = 25;

/**
 * How long a pending upgrade may sit before it is alerted on as stuck.
 *
 * 9PSB's stated production approval window is 24 to 48 hours; this adds 24 hours of
 * slack for weekends and public holidays.
 */
const STALE_PENDING_MS = 72 * 60 * 60_000;

export interface ReconcileResult {
  /** Candidates examined this pass. */
  examined: number;
  /** Terminal outcomes applied (approved or declined). */
  resolved: number;
  /** Still genuinely pending at the provider. */
  stillPending: number;
  /** Provider call failed, or the account could not be asked about. */
  errors: number;
  /** Pending long enough that a human should look. */
  stale: number;
}

/** Dependencies, injected so the pass can be tested without a live 9PSB or Postgres. */
export interface ReconcileDeps {
  listCandidates?: () => Promise<PendingUpgrade[]>;
  fetchStatus?: (accountNumber: string) => Promise<unknown>;
  applyOutcome?: (args: {
    accountNumber: string;
    upgradeStatus: string;
    upgradeMessage?: string;
  }) => Promise<void>;
  /**
   * How a settled Tier 3 outcome is applied. Tier 3 must not use `applyAccountUpgrade`,
   * which writes `identity_status`, or a Tier 3 decline would mark a Tier 2 identity FAILED.
   */
  applyTier3Outcome?: (args: {
    userId: string;
    accountNumber: string;
    approved: boolean;
    message?: string;
  }) => Promise<void>;
  now?: () => number;
}

export interface PendingUpgrade {
  userId: string;
  accountNumber: string;
  /**
   * When the upgrade entered PENDING: `identityPendingSince`, falling back to
   * `updatedAt`. Null means unknown, which the candidate query treats as very old.
   */
  pendingSince: Date | null;
  /**
   * Which tier this candidate is waiting on: 2 or 3.
   *
   * Tier 2 is keyed on `identity_status = 'PENDING'`. Tier 3 is keyed on
   * `virtual_accounts.provider_upgrade_requested_tier = '3'` with `kyc_tier < 3`, because a
   * customer awaiting Tier 3 is already VERIFIED and `clearConcludedMarkers` clears PENDING
   * once `kyc_tier >= 2`.
   */
  requestedTier: 2 | 3;
}

/** Trim to a non-empty string, or undefined. Mirrors PsbInboundWebhook's `str`. */
function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s.length > 0 ? s : undefined;
}

/**
 * The status 9PSB reports for an upgrade, from `data.upgradeStatus` or `data.message`.
 *
 * `data.status` is never read: for an unreviewed upgrade 9PSB returns
 * `{ "data": { "message": "Pending", "status": "Successful" } }`, and that field once
 * caused a false approval.
 */
export function extractUpgradeStatus(res: unknown): string | undefined {
  const data = (res as any)?.data;
  return str(data?.upgradeStatus) ?? str(data?.message);
}

/** Whether the envelope itself succeeded, i.e. we actually reached 9PSB. */
function envelopeOk(res: unknown): boolean {
  const r = res as any;
  return (
    String(r?.status ?? "").toUpperCase() === "SUCCESS" ||
    String(r?.responseCode ?? "") === "00"
  );
}

/**
 * Customers with an open Tier 2 or Tier 3 upgrade, oldest first, capped at MAX_PER_PASS.
 *
 * Inner-joined to `virtual_accounts` because `upgrade_status` is keyed on the account
 * number; a customer without one cannot be asked about.
 */
async function listCandidatesFromDb(): Promise<PendingUpgrade[]> {
  const cutoffIso = new Date(Date.now() - MIN_PENDING_AGE_MS).toISOString();

  /*
   * - The clock is `identity_pending_since`, then `provider_upgrade_requested_at` (Tier 3),
   *   then `updated_at`. `updated_at` alone is reset by unrelated writes.
   * - A missing clock counts as 'epoch' so the row is polled rather than silently excluded.
   * - Only `provider = 'psb'`; legacy Monnify/Wema accounts cannot be asked about at 9PSB.
   * - DISTINCT ON gives one row per customer, preferring the active account.
   * - Tier 3 candidates do not depend on `identity_status`, which is VERIFIED for them.
   */
  const { rows } = await db.execute(sql`
    SELECT DISTINCT ON (u.id)
           u.id                AS user_id,
           va.account_number   AS account_number,
           COALESCE(u.identity_pending_since, va.provider_upgrade_requested_at, u.updated_at) AS pending_since,
           CASE
             WHEN va.provider_upgrade_requested_tier = '3' AND u.kyc_tier < 3 THEN 3
             ELSE 2
           END                 AS requested_tier
      FROM users u
      JOIN virtual_accounts va ON va.user_id = u.id
     WHERE va.account_number IS NOT NULL
       AND va.provider = 'psb'
       AND COALESCE(u.identity_pending_since, va.provider_upgrade_requested_at, u.updated_at, 'epoch'::timestamptz)
             < ${cutoffIso}::timestamptz
       AND (
             u.identity_status = 'PENDING'
             OR (va.provider_upgrade_requested_tier = '3' AND u.kyc_tier < 3)
           )
     ORDER BY u.id,
              va.is_active DESC NULLS LAST,
              va.created_at DESC NULLS LAST
  `);

  return (rows as any[])
    .map((r) => ({
      userId: String(r.user_id),
      accountNumber: String(r.account_number),
      pendingSince: r.pending_since ? new Date(r.pending_since) : null,
      requestedTier: Number(r.requested_tier) === 3 ? (3 as const) : (2 as const),
    }))
    // Oldest first, sorted here because DISTINCT ON fixes the SQL ORDER BY. A null clock sorts oldest.
    .sort((a, b) => (a.pendingSince?.getTime() ?? 0) - (b.pendingSince?.getTime() ?? 0))
    .slice(0, MAX_PER_PASS);
}

/** How often the same customer may raise `kyc_upgrade_stuck_pending`: once a day. */
const STALE_ALERT_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * Clear PENDING markers that cannot describe an open upgrade. The candidate query never
 * selects these rows, so they would not otherwise heal.
 *
 *  1. `kyc_tier >= 2` with PENDING: already granted (card issuer webhook or admin
 *     override), so set VERIFIED.
 *  2. `kyc_tier = 0` with PENDING for over a day: an abandoned Tier 1 session, since Tier 2
 *     needs Tier 1 first. Set NULL, as the admin override does, so the customer can restart.
 *
 * Returns how many rows were corrected. Never throws.
 */
async function clearConcludedMarkers(): Promise<number> {
  try {
    const granted = await db.execute(sql`
      UPDATE users
         SET identity_status = 'VERIFIED', identity_pending_since = NULL, updated_at = now()
       WHERE identity_status = 'PENDING' AND kyc_tier >= 2
    `);

    const abandoned = await db.execute(sql`
      UPDATE users
         SET identity_status = NULL, identity_pending_since = NULL, updated_at = now()
       WHERE identity_status = 'PENDING'
         AND kyc_tier = 0
         AND COALESCE(identity_pending_since, updated_at, 'epoch'::timestamptz)
             < now() - interval '24 hours'
    `);

    const n = Number((granted as any).rowCount ?? 0) + Number((abandoned as any).rowCount ?? 0);
    if (n > 0) {
      console.log(
        `${TAG} Cleared ${n} PENDING marker(s) that could not describe an open upgrade ` +
          `(already at Tier 2, or an abandoned Tier 1 identity session).`,
      );
    }
    return n;
  } catch (err: any) {
    console.error(`${TAG} clearConcludedMarkers failed: ${err?.message ?? err}`);
    return 0;
  }
}

/**
 * Whether this customer's stuck-pending alert is due again. Reads `security_events`
 * so the throttle survives restarts.
 */
async function staleAlertDue(userId: string, nowMs: number): Promise<boolean> {
  try {
    const { rows } = await db.execute(sql`
      SELECT max(created_at) AS latest
        FROM security_events
       WHERE type = 'kyc_upgrade_stuck_pending'
         AND user_id = ${userId}
    `);
    const latest = (rows as any[])[0]?.latest;
    if (!latest) return true;
    return nowMs - new Date(latest).getTime() >= STALE_ALERT_INTERVAL_MS;
  } catch {
    // If the check fails, alert. A duplicate is better than a missed warning.
    return true;
  }
}

/**
 * Ask 9PSB about every upgrade still marked PENDING and apply the ones it has decided.
 *
 * Per-candidate errors are counted and logged. Throws only when no candidate could be reached.
 */
export async function reconcilePendingUpgrades(
  deps: ReconcileDeps = {},
): Promise<ReconcileResult> {
  const listCandidates = deps.listCandidates ?? listCandidatesFromDb;
  const fetchStatus = deps.fetchStatus ?? ((acct: string) => psbWaas.upgradeStatus(acct));
  const now = deps.now ?? (() => Date.now());
  const applyOutcome =
    deps.applyOutcome ??
    (async ({ accountNumber, upgradeStatus, upgradeMessage }) => {
      /*
       * A synthetic event through the real promotion path, so the same guards and alerts apply
       * as for a webhook. `raw.source` records that it came from a poll.
       */
      await applyAccountUpgrade(
        {
          kind: "account_upgrade",
          providerRef: `reconcile:${accountNumber}:${now()}`,
          accountNumber,
          upgradeStatus,
          upgradeMessage,
          raw: { source: "kycUpgradeReconciler", accountNumber, upgradeStatus },
        } as any,
        TAG,
      );
    });

  /*
   * Settle a Tier 3 outcome without touching identity_status.
   * Approved: raise the tier with GREATEST, re-rate compliance and sync the card issuer.
   * `nin_verified` is left alone, because Tier 3 verifies an address, not a NIN.
   * Declined: clear the Tier 3 request stamp so polling stops; a re-upload re-stamps it.
   */
  const applyTier3Outcome =
    deps.applyTier3Outcome ??
    (async ({ userId, accountNumber, approved }) => {
      if (approved) {
        await db.execute(
          sql`UPDATE users SET kyc_tier = GREATEST(kyc_tier, 3), updated_at = now() WHERE id = ${userId}`,
        );
        try {
          const { applyComplianceRisk } = await import("./compliance");
          await applyComplianceRisk(userId);
        } catch (e: any) {
          console.error(`${TAG} applyComplianceRisk failed for ${userId}:`, e?.message);
        }
        try {
          const { enqueueCardKycSync, retryCardKycNow } = await import("./cards/kycSync");
          await enqueueCardKycSync({ userId, tier: 3, reason: "psb_tier3_reconciled" });
          // The enqueue is a no-op if a row exists, and that row may be waiting on this tier, so retry it now.
          await retryCardKycNow(userId, "psb_tier3_reconciled");
        } catch (e: any) {
          console.error(`${TAG} card KYC sync enqueue failed for ${userId}:`, e?.message);
        }
      } else {
        await db.execute(
          sql`UPDATE virtual_accounts SET provider_upgrade_requested_tier = NULL WHERE account_number = ${accountNumber}`,
        );
      }
    });

  const result: ReconcileResult = {
    examined: 0,
    resolved: 0,
    stillPending: 0,
    errors: 0,
    stale: 0,
  };

  // Without 9PSB credentials every call would throw, so skip the pass.
  if (!psbWaas.psbWaasEnabled && !deps.fetchStatus) {
    return result;
  }

  // Skipped when a test injects `listCandidates`, so tests do not write to users.
  if (!deps.listCandidates) await clearConcludedMarkers();

  /*
   * Candidates we could not reach at all. Unlike `errors`, this excludes unrecognised
   * statuses, which raise their own alert and will not fix themselves on retry.
   */
  let unreachable = 0;

  const candidates = await listCandidates();
  result.examined = candidates.length;
  if (candidates.length === 0) return result;

  console.log(`${TAG} Checking ${candidates.length} pending upgrade(s) with 9PSB.`);

  for (const candidate of candidates) {
    /*
     * Sequential, not Promise.all, because these calls share 9PSB's rate limit with live transfers.
     */
    try {
      const res = await fetchStatus(candidate.accountNumber);

      if (!envelopeOk(res)) {
        unreachable += 1;
        result.errors += 1;
        console.warn(
          `${TAG} upgrade_status envelope failed for ${candidate.accountNumber} ` +
            `(user ${candidate.userId}): ${str((res as any)?.message) ?? "no message"}`,
        );
        continue;
      }

      const reported = extractUpgradeStatus(res);
      const outcome = classifyUpgradeStatus(reported);

      if (outcome === "approved" || outcome === "declined") {
        /*
         * A reconciled upgrade means the webhook was lost or failed, so it is logged.
         * Tier 3 uses `applyTier3Outcome` so a decline cannot change the Tier 2 identity_status.
         */
        if (candidate.requestedTier === 3) {
          await applyTier3Outcome({
            userId: candidate.userId,
            accountNumber: candidate.accountNumber,
            approved: outcome === "approved",
            message: str((res as any)?.data?.message),
          });
        } else {
          await applyOutcome({
            accountNumber: candidate.accountNumber,
            upgradeStatus: reported ?? "",
            upgradeMessage: str((res as any)?.data?.message),
          });
        }
        result.resolved += 1;
        console.log(
          `${TAG} Resolved a stuck tier-${candidate.requestedTier} upgrade for user ${candidate.userId} ` +
            `(${candidate.accountNumber}): 9PSB reports "${reported}" — ` +
            `no webhook had been received.`,
        );
        await logSecurityEvent("kyc_upgrade_reconciled", {
          userId: candidate.userId,
          endpoint: "cron:kyc-upgrade-reconcile",
          details:
            `9PSB reported upgrade status "${reported ?? ""}" for account ` +
            `${candidate.accountNumber}, but no account_upgrade webhook had been ` +
            `processed — the customer had been showing "Under review" since ` +
            `${candidate.pendingSince?.toISOString() ?? "an unknown time"}. ` +
            `The outcome has now been applied by the scheduled reconciler. ` +
            `Repeated occurrences mean inbound webhook delivery is unreliable.`,
        });
        continue;
      }

      /*
       * Unrecognised statuses go through `applyAccountUpgrade` so it raises its
       * `kyc_upgrade_status_unrecognised` alert, which is how we learn 9PSB changed its wording.
       */
      if (outcome === "unrecognised") {
        await applyOutcome({
          accountNumber: candidate.accountNumber,
          upgradeStatus: reported ?? "",
          upgradeMessage: str((res as any)?.data?.message),
        });
        result.errors += 1;
        continue;
      }

      // Still pending at 9PSB. A tier is never granted locally because the verifier is slow.
      result.stillPending += 1;

      // Alert when pending longer than STALE_PENDING_MS, at most once a day per customer.
      const pendingMs = candidate.pendingSince
        ? now() - candidate.pendingSince.getTime()
        : 0;
      if (pendingMs > STALE_PENDING_MS) {
        result.stale += 1;
        if (await staleAlertDue(candidate.userId, now())) {
          const days = Math.floor(pendingMs / (24 * 60 * 60_000));
          await logSecurityEvent("kyc_upgrade_stuck_pending", {
            userId: candidate.userId,
            endpoint: "cron:kyc-upgrade-reconcile",
            details:
              `Tier ${candidate.requestedTier} upgrade for account ${candidate.accountNumber} has been PENDING ` +
              `for ${days} days and 9PSB still reports "${reported}". The customer sees ` +
              `"Under review", cannot retry, and is capped at Tier 1 limits with no ` +
              `virtual card. Chase 9PSB, or clear identityStatus via ` +
              `PATCH /api/admin/users/:userId/kyc so they can resubmit. ` +
              `(Repeated at most once every 24h per customer.)`,
          });
        }
      }
    } catch (err: any) {
      unreachable += 1;
      result.errors += 1;
      console.error(
        `${TAG} upgrade_status failed for ${candidate.accountNumber} ` +
          `(user ${candidate.userId}): ${err?.message ?? err}`,
      );
    }
  }

  console.log(
    `${TAG} Pass complete — examined ${result.examined}, resolved ${result.resolved}, ` +
      `still pending ${result.stillPending}, stale ${result.stale}, errors ${result.errors}.`,
  );

  /*
   * If no candidate could be reached, throw so the scheduler records a failure, retries on the
   * next tick and eventually raises `scheduled_job_failing`. No state changed, so this is safe.
   */
  if (result.examined > 0 && unreachable === result.examined) {
    throw new Error(
      `Could not reach 9PSB for any of the ${result.examined} pending upgrade(s) — nothing was ` +
        `reconciled. Treated as a failed pass so it retries rather than waiting out the interval.`,
    );
  }

  return result;
}
