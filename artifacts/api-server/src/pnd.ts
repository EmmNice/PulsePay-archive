/**
 * Post No Debit — the local restriction, and the attempt to mirror it at the provider.
 * ─────────────────────────────────────────────────────────────────────────────
 * PND is the banking control for "this account may receive but may not pay out". It
 * is applied on a fraud report, a court order or a compliance investigation, and it
 * ends when a human lifts it rather than when a timer expires.
 *
 * ── THE ORDER OF OPERATIONS IS THE WHOLE DESIGN ──────────────────────────────
 *
 *   1. Write the local restriction. Synchronous, transactional, binding immediately.
 *   2. Record the intent to tell the provider. Also synchronous, same transaction.
 *   3. Try to tell the provider. Asynchronous, retried, allowed to fail.
 *
 * Step 1 must not wait on step 3, and this is not a performance argument. PND is
 * applied at the moment somebody believes money is being stolen. A design that calls
 * 9PSB first and applies the local lock on success would leave the account fully able
 * to pay out for as long as the provider takes to answer — and completely unrestricted
 * if it times out. The local lock is the control; the provider call is reconciliation.
 *
 * Step 2 is in the same transaction as step 1 so that "restricted locally" and "we
 * owe the provider a call" cannot disagree. A restriction applied without its sync row
 * is a divergence nobody will ever discover.
 *
 * ── WHAT 9PSB CAN ACTUALLY DO ────────────────────────────────────────────────
 *
 * As of this writing: nothing that is exactly PND. Their WAAS API exposes
 * `change_wallet_status(accountNumber, ACTIVE|SUSPENDED)`, which is a bigger hammer —
 * it stops inbound as well — and `wallet_upgrade`, which is for tiers. There is no
 * debit-only restriction and no custom-limit call.
 *
 * So the adapter below deliberately reports `unsupported` rather than silently
 * substituting SUSPEND. Suspending a wallet to achieve PND would stop the customer's
 * salary from arriving, which is both disproportionate and the opposite of what PND
 * means. That decision belongs to a compliance officer looking at the case, not to a
 * fallback branch in a sync worker.
 */

import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { complianceSyncLogs, users } from "@workspace/db";
import { db } from "./db.js";

// ── The local restriction ────────────────────────────────────────────────────

export interface PndState {
  restricted: boolean;
  since: Date | null;
  reason: string | null;
  appliedBy: string | null;
}

/** Read one account's PND state. */
export async function pndStateFor(userId: string): Promise<PndState> {
  const [row] = await db
    .select({
      at: users.pndRestrictedAt,
      reason: users.pndReason,
      by: users.pndAppliedBy,
    })
    .from(users)
    .where(eq(users.id, userId));

  return {
    restricted: !!row?.at,
    since: row?.at ?? null,
    reason: row?.reason ?? null,
    appliedBy: row?.by ?? null,
  };
}

/**
 * The message a restricted customer sees when a payment is refused.
 *
 * Names the restriction and points at support, and deliberately does NOT reproduce
 * the internal reason verbatim even though it is stored. A reason written for a
 * compliance file ("suspected mule account, NIBSS report 4471") is not a sentence to
 * show the person it accuses — it discloses the investigation and invites them to
 * work around it. Support can explain what is appropriate case by case.
 */
export const PND_CUSTOMER_MESSAGE =
  "Outgoing payments are on hold on this account while we complete a review. " +
  "Money can still be paid in. Please contact support@pulsepay.com.ng — they can tell you what is needed.";

export type PndOperation = "pnd_apply" | "pnd_lift";

/**
 * Apply or lift PND, and queue the provider notification in the same transaction.
 *
 * Returns the sync row id so a caller can report it. Throws only if the local write
 * fails, which is correct: if we cannot restrict the account we must not report
 * success to the admin who asked for it.
 */
export async function setPnd(args: {
  userId: string;
  restricted: boolean;
  reason: string;
  actorId: string;
  /** The provider holding the customer's account, e.g. "psb". */
  provider: string;
  /** Account number at the provider, for the sync payload. */
  accountNumber?: string | null;
}): Promise<{ syncLogId: number | null; alreadyInState: boolean }> {
  return db.transaction(async (tx) => {
    /*
     * Conditional on the current state, so applying PND twice does not overwrite the
     * original `pnd_restricted_at` with a later timestamp. When the restriction started
     * is the fact a court order or a NIBSS report is measured against, and losing it to
     * a duplicate click would be losing evidence.
     */
    const [changed] = await tx
      .update(users)
      .set(
        args.restricted
          ? {
              pndRestrictedAt: new Date(),
              pndReason: args.reason,
              pndAppliedBy: args.actorId,
              updatedAt: new Date(),
            }
          : {
              pndRestrictedAt: null,
              pndReason: null,
              pndAppliedBy: null,
              updatedAt: new Date(),
            },
      )
      .where(
        and(
          eq(users.id, args.userId),
          args.restricted ? isNull(users.pndRestrictedAt) : isNotNull(users.pndRestrictedAt),
        ),
      )
      .returning({ id: users.id });

    if (!changed) return { syncLogId: null, alreadyInState: true };

    /*
     * The sync row, in the SAME transaction as the restriction.
     *
     * A restriction applied without its sync row is a divergence from the provider that
     * nobody will ever discover — the local lock works, the bank never hears, and there
     * is no record that it should have.
     */
    const [logRow] = await tx
      .insert(complianceSyncLogs)
      .values({
        userId: args.userId,
        provider: args.provider,
        operation: args.restricted ? "pnd_apply" : "pnd_lift",
        // No BVN, NIN or documents. The provider call rebuilds what it needs from
        // `users` at send time, so this table never becomes a second copy of identity
        // data with its own retention problem.
        detail: {
          reason: args.reason,
          accountNumber: args.accountNumber ?? null,
        },
        actorId: args.actorId,
      })
      .returning({ id: complianceSyncLogs.id });

    return { syncLogId: logRow?.id ?? null, alreadyInState: false };
  });
}

// ── The provider side ────────────────────────────────────────────────────────

export type RestrictionSyncOutcome =
  /** The provider applied it. */
  | { status: "synced"; note: string }
  /** Transient — try again later. */
  | { status: "retry"; error: string }
  /** The provider has no endpoint for this. A human must act at the provider. */
  | { status: "unsupported"; error: string };

/**
 * What a provider adapter must implement to participate in restriction sync.
 *
 * An interface rather than a direct 9PSB call, for the reason the brief gives and one
 * it does not. The stated reason: when an endpoint appears, only the adapter changes.
 * The unstated one: PulsePay already holds customer money at more than one provider,
 * and a restriction that is only ever mirrored to 9PSB would silently leave the card
 * issuer unrestricted — a PND'd customer could still spend a funded USD card.
 */
export interface RestrictionProvider {
  readonly name: string;
  /** Whether this provider can be told about restrictions at all. */
  supportsRestrictions(): boolean;
  applyRestriction(args: {
    userId: string;
    accountNumber: string | null;
    reason: string;
  }): Promise<RestrictionSyncOutcome>;
  liftRestriction(args: {
    userId: string;
    accountNumber: string | null;
  }): Promise<RestrictionSyncOutcome>;
}

/**
 * 9PSB.
 *
 * Reports `unsupported` for both operations, which is the truthful answer today and
 * is deliberately not disguised as a failure. `failed` would put the row in a retry
 * queue that can never succeed and would page somebody every backoff step; `skipped`
 * would suggest we chose not to bother. `unsupported` says what is true: no amount of
 * retrying will work, and somebody has to act at the bank by hand.
 *
 * The obvious substitute is `change_wallet_status(SUSPENDED)`, and it is deliberately
 * NOT used. Suspension stops inbound as well as outbound, so it would stop the
 * customer's salary arriving — disproportionate, and the opposite of what PND means.
 * Reaching for it is a compliance decision about a specific case, not a fallback.
 */
export const psbRestrictionProvider: RestrictionProvider = {
  name: "psb",
  supportsRestrictions: () => false,
  async applyRestriction() {
    return {
      status: "unsupported",
      error:
        "9PSB exposes no debit-only restriction. change_wallet_status(SUSPENDED) would also stop " +
        "inbound credits, which PND must not. Apply the restriction with 9PSB directly.",
    };
  },
  async liftRestriction() {
    return {
      status: "unsupported",
      error: "9PSB exposes no debit-only restriction to lift. Confirm with 9PSB directly.",
    };
  },
};

const PROVIDERS: Record<string, RestrictionProvider> = {
  [psbRestrictionProvider.name]: psbRestrictionProvider,
};

export function restrictionProviderFor(name: string): RestrictionProvider | null {
  return PROVIDERS[name] ?? null;
}

/**
 * How long to wait before each retry, and how many are allowed.
 *
 * Deliberately shorter and fewer than the email outbox's ladder. A restriction sync
 * that has not landed in an hour is not going to be fixed by waiting eight more — it
 * needs a person — and an operator who has to wait half a day to find out that a
 * restriction never reached the bank has been told too late.
 */
export const RESTRICTION_BACKOFF_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000];
export const RESTRICTION_MAX_ATTEMPTS = RESTRICTION_BACKOFF_MS.length + 1;

export function nextRestrictionDelayMs(attempts: number): number | null {
  if (attempts < 1) return RESTRICTION_BACKOFF_MS[0];
  return RESTRICTION_BACKOFF_MS[attempts - 1] ?? null;
}

export interface SyncStats {
  claimed: number;
  synced: number;
  retrying: number;
  failed: number;
  unsupported: number;
}

/**
 * Push queued restrictions to their providers. Never throws.
 *
 * Claimed with `FOR UPDATE SKIP LOCKED` and the attempt counted in the same
 * statement, for the same reasons as the email outbox: two overlapping passes must not
 * both call the provider, and a process killed mid-call must not retry forever.
 */
export async function drainRestrictionSync(limit = 50): Promise<SyncStats> {
  const stats: SyncStats = { claimed: 0, synced: 0, retrying: 0, failed: 0, unsupported: 0 };

  const claimed = await db.execute(sql`
    UPDATE ${complianceSyncLogs}
       SET attempts = ${complianceSyncLogs.attempts} + 1,
           updated_at = now()
     WHERE id IN (
       SELECT id FROM ${complianceSyncLogs}
        WHERE status = 'pending'
          AND next_attempt_at <= now()
          AND operation IN ('pnd_apply', 'pnd_lift', 'restriction_apply', 'restriction_lift')
        ORDER BY next_attempt_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
     )
    RETURNING *
  `);

  const rows: any[] = Array.isArray(claimed) ? claimed : ((claimed as any)?.rows ?? []);
  if (rows.length === 0) return stats;
  stats.claimed = rows.length;

  for (const raw of rows) {
    const row = {
      id: raw.id as number,
      userId: (raw.userId ?? raw.user_id) as string,
      provider: raw.provider as string,
      operation: raw.operation as string,
      attempts: raw.attempts as number,
      detail: (raw.detail ?? {}) as { reason?: string; accountNumber?: string | null },
    };

    const provider = restrictionProviderFor(row.provider);
    let outcome: RestrictionSyncOutcome;

    if (!provider) {
      outcome = {
        status: "unsupported",
        error: `No restriction adapter registered for provider "${row.provider}".`,
      };
    } else {
      try {
        const isApply = row.operation === "pnd_apply" || row.operation === "restriction_apply";
        outcome = isApply
          ? await provider.applyRestriction({
              userId: row.userId,
              accountNumber: row.detail.accountNumber ?? null,
              reason: row.detail.reason ?? "compliance restriction",
            })
          : await provider.liftRestriction({
              userId: row.userId,
              accountNumber: row.detail.accountNumber ?? null,
            });
      } catch (err) {
        outcome = {
          status: "retry",
          error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
        };
      }
    }

    if (outcome.status === "synced") {
      stats.synced += 1;
      await db
        .update(complianceSyncLogs)
        .set({ status: "synced", syncedAt: new Date(), lastError: null, updatedAt: new Date() })
        .where(eq(complianceSyncLogs.id, row.id))
        .catch(() => {});
      continue;
    }

    if (outcome.status === "unsupported") {
      /*
       * Terminal, and NOT counted as a failure.
       *
       * The local restriction is in force — this only records that the provider was
       * never told, and why. Marking it `failed` would put an unactionable row in the
       * queue an operator scans for real problems, and every PND would sit there
       * forever looking broken.
       */
      stats.unsupported += 1;
      await db
        .update(complianceSyncLogs)
        .set({ status: "unsupported", lastError: outcome.error.slice(0, 500), updatedAt: new Date() })
        .where(eq(complianceSyncLogs.id, row.id))
        .catch(() => {});
      console.warn(
        `[PND] ${row.operation} for ${row.userId} cannot be synced to ${row.provider}: ${outcome.error}`,
      );
      continue;
    }

    const delay = nextRestrictionDelayMs(row.attempts);
    if (delay === null || row.attempts >= RESTRICTION_MAX_ATTEMPTS) {
      stats.failed += 1;
      await db
        .update(complianceSyncLogs)
        .set({
          status: "failed",
          lastError: `${outcome.error} (gave up after ${row.attempts} attempt(s))`.slice(0, 500),
          updatedAt: new Date(),
        })
        .where(eq(complianceSyncLogs.id, row.id))
        .catch(() => {});
      console.error(
        `[PND] ${row.operation} for ${row.userId} FAILED at ${row.provider} — ${outcome.error}`,
      );
      continue;
    }

    stats.retrying += 1;
    await db
      .update(complianceSyncLogs)
      .set({
        nextAttemptAt: new Date(Date.now() + delay),
        lastError: outcome.error.slice(0, 500),
        updatedAt: new Date(),
      })
      .where(eq(complianceSyncLogs.id, row.id))
      .catch(() => {});
  }

  console.log(
    `[PND] restriction sync: ${stats.claimed} claimed, ${stats.synced} synced, ` +
      `${stats.retrying} retrying, ${stats.failed} failed, ${stats.unsupported} unsupported`,
  );
  return stats;
}
