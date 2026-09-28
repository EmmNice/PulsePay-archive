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
  /**
   * How a settled TIER 3 outcome is applied. Separate from `applyOutcome` because tier 3 must
   * NOT go through `applyAccountUpgrade`: that path writes `identity_status`, and a tier-3
   * DECLINE would then flip a tier-2-verified customer to FAILED — corrupting a valid tier-2
   * identity on the strength of an unrelated tier-3 refusal. Injected for testing.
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
   * When the upgrade entered PENDING.
   *
   * `users.identityPendingSince`, falling back to `users.updatedAt` for rows submitted
   * before that column existed. Null means unknown, which the candidate query treats as
   * very old rather than excluding — see listCandidatesFromDb.
   */
  pendingSince: Date | null;
  /**
   * Which tier this candidate is waiting on: 2 or 3.
   *
   * The two are selected by DIFFERENT signals and settled by DIFFERENT code, so the loop has
   * to tell them apart. A tier-2 review is keyed on `identity_status = 'PENDING'`; a tier-3
   * request is keyed on `virtual_accounts.provider_upgrade_requested_tier = '3'` with our tier
   * still below 3 — deliberately NOT on `identity_status`, because a tier-2-verified customer
   * awaiting tier 3 has `identity_status = 'VERIFIED'`, and `clearConcludedMarkers` wipes any
   * PENDING marker the instant `kyc_tier >= 2`. Reusing that column is exactly what would
   * permanently exclude an already-promoted customer from the tier-3 poll.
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
  const cutoffIso = new Date(Date.now() - MIN_PENDING_AGE_MS).toISOString();

  /*
   * Written as raw SQL because three of the four fixes below are about NULL handling and
   * row multiplicity, which are far clearer stated directly than assembled from helpers.
   *
   * 1. THE CLOCK IS `identity_pending_since`, falling back to `updated_at`.
   *    `updated_at` is a generic row-touch column. Any unrelated write — a profile edit,
   *    a compliance re-rating, the card KYC sync — used to push the row back inside the
   *    30-minute cutoff, so a row touched often enough was NEVER polled, and reset the
   *    72-hour stale clock so the alert could be deferred indefinitely.
   *
   * 2. A MISSING CLOCK MEANS "VERY OLD", NOT "EXCLUDED".
   *    The previous `updated_at < cutoff` silently dropped NULL rows: a comparison with
   *    NULL is unknown, not false, so the row never matched and the upgrade was
   *    unreconcilable forever with nothing to indicate it. `COALESCE(..., 'epoch')` makes
   *    an unknown start date the oldest possible instead of invisible — the safe
   *    direction, because being polled early costs one provider call and being excluded
   *    costs the customer their upgrade.
   *
   * 3. ONLY 9PSB ACCOUNTS.
   *    `virtual_accounts.provider` is 'psb' or 'legacy'. Legacy rows are Monnify/Wema
   *    account numbers, and `upgrade_status` was being called on them against 9PSB every
   *    hour — a guaranteed envelope error per pass, per customer, forever, burying real
   *    failures in noise.
   *
   * 4. ONE ROW PER CUSTOMER.
   *    A customer with several virtual accounts was returned once per account, so they
   *    consumed several of the 25 slots and were polled several times per pass.
   *    DISTINCT ON picks the active 9PSB account deterministically.
   */
  /*
   * TWO candidate kinds, in one query.
   *
   *   · TIER 2 — `identity_status = 'PENDING'`, the review-in-progress marker the tier-2 route
   *     writes and the webhook clears.
   *   · TIER 3 — `provider_upgrade_requested_tier = '3'` with `kyc_tier < 3`: a dedicated tier-3
   *     request was sent (the proof-of-address upload stamps it) and we have not yet recorded the
   *     grant. This is INDEPENDENT of `identity_status`, which is the whole point — a tier-3
   *     candidate is a tier-2-VERIFIED customer, so keying on PENDING would never find them and
   *     `clearConcludedMarkers` would wipe any PENDING we set. That combination is the
   *     "permanently excludes an already-promoted customer" bug, fixed by not depending on the
   *     shared column at all.
   *
   * The clock gains `provider_upgrade_requested_at` in its COALESCE chain so a tier-3 request has
   * an accurate age even though `identity_pending_since` is (correctly) null for it.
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
    /*
     * Oldest first, applied after DISTINCT ON.
     *
     * DISTINCT ON dictates its own ORDER BY (the distinct key must lead), so the queue
     * order cannot also be expressed there. Sorting here and then capping keeps the
     * promise that a backlog drains in the order customers have been waiting — a null
     * clock sorts oldest, consistent with the COALESCE above.
     */
    .sort((a, b) => (a.pendingSince?.getTime() ?? 0) - (b.pendingSince?.getTime() ?? 0))
    .slice(0, MAX_PER_PASS);
}

/**
 * How often the same customer may raise `kyc_upgrade_stuck_pending`.
 *
 * The alert fired on every hourly pass, so one customer waiting a week produced 81
 * identical high-severity events. That is not a louder alarm, it is a quieter one: a
 * feed where the same row repeats hourly is a feed people filter out, and the next
 * genuinely new problem arrives underneath eighty copies of a known one.
 *
 * Once a day per customer keeps it visible without it becoming wallpaper.
 */
const STALE_ALERT_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * Clear PENDING markers that cannot possibly still describe an open upgrade.
 *
 * Two states were found in production, and neither is reachable by the candidate query,
 * so neither would ever have healed on its own:
 *
 *  1. `kyc_tier >= 2` AND `identity_status = 'PENDING'`. The upgrade this marker refers
 *     to has already been granted — by the card issuer's `customer.kyc.approved` webhook, which
 *     raises the tier without clearing the marker, or by an admin override. The customer
 *     is fine, but they appear in `GET /api/admin/kyc/pending` for ever as an applicant
 *     with nothing outstanding, and if they ever gain a 9PSB account they get polled
 *     hourly about an upgrade that concluded.
 *
 *  2. `kyc_tier = 0` AND `identity_status = 'PENDING'` for more than a day. Tier 2 cannot
 *     be applied for from Tier 0 — `POST /api/kyc/nin` refuses below Tier 1 — so this can
 *     only be an abandoned Tier 1 identity/OTP session, which writes the same shared
 *     column. Tier 1 grants synchronously, so it never legitimately sits in review.
 *     Left set, it makes a customer who simply gave up look like a pending review.
 *
 * Set to NULL rather than FAILED for case 2: NULL is what the admin override writes for
 * "no application open", and it is what lets the customer start again. FAILED would tell
 * them a verification was rejected, which is not what happened.
 *
 * Returns how many rows were corrected. Never throws — a self-heal must not be able to
 * abandon the pass it runs at the start of.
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
 * Whether this customer's stuck-pending alert is due again.
 *
 * Reads `security_events` rather than keeping an in-memory set, because the process
 * restarts on every deploy and an in-memory guard would let the spam back in one
 * release later.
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
    // If the check itself fails, alert. A missed warning is worse than a duplicate one.
    return true;
  }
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

  /*
   * Settle a tier-3 outcome WITHOUT touching identity_status.
   *
   *   · approved — raise the tier with GREATEST (never a demotion), then re-rate compliance and
   *     sync the issuer at tier 3. `identity_status` stays VERIFIED and `nin_verified` is left
   *     exactly as tier 2 set it: tier 3 verifies an ADDRESS, not a NIN, so asserting NIN here
   *     would be false for a customer who reached tier 2 with a licence or passport.
   *   · declined — clear the tier-3 request stamp so the poll stops (and the admin approve gate
   *     correctly refuses again), and leave the tier-2 identity untouched. The decline is recorded
   *     by the caller's security event; a re-upload re-stamps the request and resumes.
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
          /*
           * And reconsider anything already waiting. The enqueue does nothing when a row for this
           * tier exists, and an existing row may have stopped precisely because the tier had not
           * been reached — which is what just changed.
           */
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

  /*
   * Tidy impossible markers before selecting candidates, so a row that should not be in
   * the set is not polled this pass. Only when the real query is in use — an injected
   * `listCandidates` means a unit test is controlling the input, and writing to the users
   * table underneath it would be a surprise.
   */
  if (!deps.listCandidates) await clearConcludedMarkers();

  /*
   * Candidates we could not get an answer about AT ALL, as distinct from `result.errors`.
   *
   * `errors` also counts a status 9PSB returned that we do not recognise — which is a reached provider
   * and a real answer, just one nobody has taught us. The two need opposite handling: an unreachable
   * provider should make the pass fail so it retries within the minute, while an unrecognised status
   * will not fix itself by asking again and already raises its own high-severity alert per customer.
   * Retrying that on every tick would only spam it.
   */
  let unreachable = 0;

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
         * The webhook never landed, or landed and failed. Finishing it here is the
         * whole point of this module — and it is logged loudly, because a
         * reconciled upgrade means a lost webhook, which is a provider-integration
         * fact worth knowing rather than a routine success.
         *
         * Tier 3 takes its own path (`applyTier3Outcome`) so a decline cannot rewrite the
         * customer's tier-2 identity_status; tier 2 keeps the shared `applyAccountUpgrade`,
         * where FAILED is the correct decline state.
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

      /*
       * Genuinely pending at the provider, and it stays that way.
       *
       * This pass used to complete such an upgrade itself, granting the tier locally and
       * recording `identity_status = 'SIMULATED'` to note that nothing had verified it. The
       * observation behind that was correct — their queue accepts a request and then sits on
       * it indefinitely, which is measured and escalated with them — but the conclusion was
       * not. A tier asserts that an identity was verified to a standard; granting one because
       * the verifier is unresponsive makes us the verifier, and it left customers holding a
       * tier the bank had never checked.
       *
       * So a pending upgrade now stays pending, and the wait is reported below rather than
       * resolved by fiat.
       */
      result.stillPending += 1;

      /*
       * Pending, but for how long?
       *
       * A customer who cannot act, cannot retry, and is invisible in the admin
       * queue does not get to wait indefinitely without somebody being told. This
       * is the timeout the flow never had.
       *
       * Throttled per customer: this used to fire on every hourly pass, so one week-long
       * wait produced 81 identical high-severity events and made the security feed
       * something to be scrolled past.
       */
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
   * A pass that reached nobody is a FAILED pass, not a quiet one.
   *
   * Every provider error above is counted and swallowed so one unreachable account cannot abandon the
   * other twenty-four. But when EVERY candidate errored — 9PSB down, credentials rejected, the network
   * gone — returning normally told the scheduler the job had succeeded. It would then record a success,
   * wait a full hour, and show green while achieving nothing, which is the same silence that let a
   * customer sit unapproved for a fortnight.
   *
   * Throwing costs nothing, because a pass where every call failed changed no state by definition. The
   * scheduler leaves `last_success_at` alone (so this retries on the next tick rather than in an hour)
   * and raises `scheduled_job_failing` once it has happened repeatedly.
   */
  if (result.examined > 0 && unreachable === result.examined) {
    throw new Error(
      `Could not reach 9PSB for any of the ${result.examined} pending upgrade(s) — nothing was ` +
        `reconciled. Treated as a failed pass so it retries rather than waiting out the interval.`,
    );
  }

  return result;
}
