/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Tier 2 upgrade reconciliation — the exit that did not exist.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * `POST /api/kyc/nin` submits a 9PSB §6a `wallet_upgrade` and writes
 * `users.identityStatus = 'PENDING'`. The mobile and web KYC screens render that
 * as "Under review", and `tier2MilestoneState` makes the milestone
 * NON-INTERACTIVE while it holds — deliberately, so a customer cannot fire a
 * second upgrade at the provider while the first is open.
 *
 * The only thing that ever cleared it was an inbound `account_upgrade` webhook.
 * There was no poll, no timeout, and no admin visibility:
 *
 *   • `scheduleCronJob` had exactly two callers, both push-notification passes.
 *   • `psbWaas.upgradeStatus()` had ONE non-test caller — inside the webhook's own
 *     `confirm()`. It was never asked unprompted.
 *   • `GET /api/admin/kyc/pending` filters on `kycStatus`, which a Tier 2 upgrade
 *     never touches, so a stuck applicant was structurally invisible to staff.
 *
 * So if 9PSB approved the upgrade and the webhook was lost — dropped delivery, a
 * deploy mid-flight, a 500 from us, or simply never sent in the first place — the
 * customer sat on "Under review" permanently, unable to retry, capped at Tier 1
 * limits, with no virtual card, and nobody at PulsePay could see them. That is the
 * defect reported as "for tier 2 I have stuck there".
 *
 * This module asks 9PSB the question the webhook was supposed to answer.
 *
 * Design constraints that matter:
 *
 *   1. It does NOT decide outcomes or write `users` itself. Classification comes
 *      from `classifyUpgradeStatus` and promotion goes through
 *      `applyAccountUpgrade` — the same two functions the webhook uses. A second
 *      copy of either is how a poller starts granting Tier 2 on a status the
 *      webhook considers pending.
 *   2. It reads the outcome from `data.message`, NOT `data.status`. `data.status`
 *      describes the status REQUEST and reads "Successful" while the upgrade is
 *      still pending; trusting it granted Tier 2 on unreviewed upgrades once
 *      already. See the long note in PsbInboundWebhook.confirm().
 *   3. A pending answer changes nothing. Only Completed/Approved and
 *      Declined/Rejected/Failed are terminal, and this is idempotent: a customer
 *      already promoted by the webhook simply is not in the candidate set.
 *   4. It is bounded — a batch cap and a per-call concurrency of one — because it
 *      spends billable provider calls and shares 9PSB's rate limit with live
 *      transfers. Reconciliation must never crowd out money movement.
 */

import { and, eq, isNotNull, lt, sql } from "drizzle-orm";
import { users, virtualAccounts } from "@workspace/db";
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
 * 9PSB's own webhook is the fast path and normally wins, so the poll waits for it to
 * have had a fair chance first — including its retries. 9PSB have confirmed in writing
 * that they retry a webhook **5 times**, so "a fair chance" is not one delivery
 * attempt; 30 minutes covers the sequence rather than racing it.
 *
 * This was 10 minutes, chosen before their retry count was known. Polling an upgrade
 * while the provider is still trying to tell us about it spends a billable call to
 * learn something already in flight.
 */
const MIN_PENDING_AGE_MS = 30 * 60_000;

/**
 * Most upgrades reconciled per pass.
 *
 * Each one is a billable `upgrade_status` call against the same 9PSB rate limit
 * that live name enquiries and transfers use. An unbounded batch after an outage
 * would be a self-inflicted denial of service on the money path, so the backlog is
 * drained across passes instead of all at once.
 */
const MAX_PER_PASS = 25;

/**
 * How long a pending upgrade may sit before it is treated as a stuck case worth
 * alerting on rather than a slow review.
 *
 * 72 hours, and that number now comes from 9PSB rather than from a guess.
 *
 * They have stated their production approval window is **24 to 48 hours**. This was
 * originally 14 days, written when the turnaround was unknown and picked as "surely
 * something is wrong by now" — which made the alert almost useless: a customer whose
 * webhook was lost would have waited SEVEN TIMES the provider's own SLA, unable to
 * retry and invisible to staff, before anyone was told.
 *
 * 48h SLA + 24h of slack. The slack matters: it absorbs a weekend or a public holiday
 * without crying wolf, and an alert that fires on normal latency is an alert people
 * learn to close without reading.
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

/**
 * Dependencies, injected so the batching, the age filter and the
 * `data.message`-over-`data.status` precedence can be tested without a live 9PSB
 * or a real Postgres.
 */
export interface ReconcileDeps {
  listCandidates?: () => Promise<PendingUpgrade[]>;
  fetchStatus?: (accountNumber: string) => Promise<unknown>;
  applyOutcome?: (args: {
    accountNumber: string;
    upgradeStatus: string;
    upgradeMessage?: string;
  }) => Promise<void>;
  now?: () => number;
}

export interface PendingUpgrade {
  userId: string;
  accountNumber: string;
  /** When the upgrade entered PENDING, as best we can tell (`users.updatedAt`). */
  pendingSince: Date | null;
}

/** Trim to a non-empty string, or undefined. Mirrors PsbInboundWebhook's `str`. */
function str(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s.length > 0 ? s : undefined;
}

/**
 * The status 9PSB reports for an upgrade, read from the correct field.
 *
 * `data.message` FIRST and `data.status` never.
 *
 * A real sandbox response for an account with an unreviewed upgrade:
 *
 *   { "status": "SUCCESS", "message": "Status request successful",
 *     "data": { "message": "Pending", "status": "Successful" } }
 *
 * `data.status` is the envelope's own success wording. `classifyUpgradeStatus`
 * treats "SUCCESSFUL" as pending precisely so that reading the wrong field cannot
 * grant a tier — but it would still be the wrong field, and it is the field that
 * caused a false approval before. `data.upgradeStatus` is preferred over both when
 * present, because that is 9PSB naming the thing explicitly.
 */
export function extractUpgradeStatus(res: unknown): string | undefined {
  const data = (res as any)?.data;
  return str(data?.upgradeStatus) ?? str(data?.message);
}

/** Whether the envelope itself succeeded — i.e. we actually reached 9PSB. */
function envelopeOk(res: unknown): boolean {
  const r = res as any;
  return (
    String(r?.status ?? "").toUpperCase() === "SUCCESS" ||
    String(r?.responseCode ?? "") === "00"
  );
}

/**
 * Customers whose Tier 2 upgrade is still open, oldest first.
 *
 * Joined to `virtual_accounts` because `upgrade_status` is keyed on the account
 * number, not the user. `INNER` on purpose: a pending upgrade for a customer with
 * no virtual account cannot be asked about, and silently carrying it through as a
 * null account number would spend a malformed provider call per pass forever.
 *
 * Oldest first so a backlog drains in the order customers have been waiting,
 * rather than the newest applicant repeatedly jumping a queue capped at
 * MAX_PER_PASS.
 */
async function listCandidatesFromDb(): Promise<PendingUpgrade[]> {
  const cutoff = new Date(Date.now() - MIN_PENDING_AGE_MS);
  const rows = await db
    .select({
      userId: users.id,
      accountNumber: virtualAccounts.accountNumber,
      pendingSince: users.updatedAt,
    })
    .from(users)
    .innerJoin(virtualAccounts, eq(virtualAccounts.userId, users.id))
    .where(
      and(
        eq(users.identityStatus, "PENDING"),
        isNotNull(virtualAccounts.accountNumber),
        // Give the webhook its chance first.
        lt(users.updatedAt, cutoff),
      ),
    )
    .orderBy(sql`${users.updatedAt} ASC NULLS FIRST`)
    .limit(MAX_PER_PASS);

  return rows.map((r) => ({
    userId: r.userId,
    accountNumber: String(r.accountNumber),
    pendingSince: r.pendingSince ?? null,
  }));
}

/**
 * Ask 9PSB what became of every upgrade still marked PENDING, and finish the ones
 * it has decided.
 *
 * Never throws: it is a background pass, and one customer's unreachable account
 * must not abandon the rest of the batch. Errors are counted and logged.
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
       * A synthetic event, run through the real promotion path.
       *
       * `applyAccountUpgrade` takes a NormalizedInboundEvent because that is what
       * the webhook hands it, but it only reads `accountNumber`, `upgradeStatus`
       * and `upgradeMessage`. Constructing one here means the GREATEST() guard,
       * `ninVerified`, the compliance re-rating and the unrecognised-status
       * security event all apply to a reconciled upgrade exactly as they do to a
       * webhook-delivered one.
       *
       * `kind` is tagged as the same event so anything downstream reading it sees
       * an account upgrade, and `raw` records that this came from a poll rather
       * than a delivery — the audit trail should not imply a webhook arrived.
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

  const result: ReconcileResult = {
    examined: 0,
    resolved: 0,
    stillPending: 0,
    errors: 0,
    stale: 0,
  };

  /*
   * Nothing to ask when 9PSB is not configured.
   *
   * Checked before the query rather than per candidate: without credentials every
   * `upgradeStatus` call throws, so a pass would log one failure per pending
   * customer per interval and bury real errors under the noise.
   */
  if (!psbWaas.psbWaasEnabled && !deps.fetchStatus) {
    return result;
  }

  const candidates = await listCandidates();
  result.examined = candidates.length;
  if (candidates.length === 0) return result;

  console.log(`${TAG} Checking ${candidates.length} pending upgrade(s) with 9PSB.`);

  for (const candidate of candidates) {
    /*
     * Sequential, not Promise.all.
     *
     * These calls share 9PSB's rate limit with live transfers and name enquiries.
     * Firing twenty-five at once is how a reconciliation pass makes a customer's
     * transfer fail, which is a strictly worse outcome than a slow pass.
     */
    try {
      const res = await fetchStatus(candidate.accountNumber);

      if (!envelopeOk(res)) {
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
         * The webhook never landed, or landed and failed. Finishing it here is the
         * whole point of this module — and it is logged loudly, because a
         * reconciled upgrade means a lost webhook, which is a provider-integration
         * fact worth knowing rather than a routine success.
         */
        await applyOutcome({
          accountNumber: candidate.accountNumber,
          upgradeStatus: reported ?? "",
          upgradeMessage: str((res as any)?.data?.message),
        });
        result.resolved += 1;
        console.log(
          `${TAG} Resolved a stuck upgrade for user ${candidate.userId} ` +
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
       * `unrecognised` is NOT treated as still-pending here.
       *
       * `applyAccountUpgrade` already records a high-severity
       * `kyc_upgrade_status_unrecognised` event for a status nobody has taught us,
       * and that alert is the only way we would learn 9PSB had changed its
       * approval spelling — in which case every upgraded customer is silently
       * stuck on Tier 1. Passing it through means the poller raises it too, so the
       * alarm no longer depends on a webhook arriving.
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

      result.stillPending += 1;

      /*
       * Genuinely pending, but for how long?
       *
       * A customer who cannot act, cannot retry, and is invisible in the admin
       * queue does not get to wait indefinitely without somebody being told. This
       * is the timeout the flow never had.
       */
      const pendingMs = candidate.pendingSince
        ? now() - candidate.pendingSince.getTime()
        : 0;
      if (pendingMs > STALE_PENDING_MS) {
        result.stale += 1;
        const days = Math.floor(pendingMs / (24 * 60 * 60_000));
        await logSecurityEvent("kyc_upgrade_stuck_pending", {
          userId: candidate.userId,
          endpoint: "cron:kyc-upgrade-reconcile",
          details:
            `Tier 2 upgrade for account ${candidate.accountNumber} has been PENDING ` +
            `for ${days} days and 9PSB still reports "${reported}". The customer sees ` +
            `"Under review", cannot retry, and is capped at Tier 1 limits with no ` +
            `virtual card. Chase 9PSB, or clear identityStatus via ` +
            `PATCH /api/admin/users/:userId/kyc so they can resubmit.`,
        });
      }
    } catch (err: any) {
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
  return result;
}
