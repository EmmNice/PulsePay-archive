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
 * ── WHERE PND IS ENFORCED, AND WHY THAT IS US ────────────────────────────────
 *
 * 9PSB have confirmed that PND is PulsePay's to enforce: money may land in the account,
 * and stopping it leaving is our responsibility, with no call to make and nothing to
 * mirror. Their WAAS API has no debit-only restriction — only
 * `change_wallet_status(ACTIVE|SUSPENDED)`, a bigger hammer that stops inbound too, and
 * `wallet_upgrade` for tiers.
 *
 * That confirmation changes the meaning of the sync record rather than the design. It is
 * NOT a gap waiting for an endpoint; local enforcement is the architecture. So the
 * adapter reports `not_required` and says so, instead of telling an operator to contact
 * 9PSB — which would have them raise a ticket with the bank for every single PND, for a
 * control the bank has told us it does not hold.
 *
 * The consequence is that our own coverage has to be complete, because nothing is behind
 * it:
 *
 *   · the naira wallet     → evaluateSpend, inside the debit transaction
 *   · inbound credits      → held in escrow rather than banked
 *   · funded USD cards     → frozen, because dollars already at the issuer are spendable
 *                            at any merchant without touching a PulsePay route
 *
 * The third is the one that is easy to miss and would quietly make PND ineffective.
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
}): Promise<{
  syncLogId: number | null;
  alreadyInState: boolean;
  /** Cards frozen (or unfrozen) as part of this change. */
  cardsAffected: number;
}> {
  const written = await db.transaction(async (tx) => {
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

  if (written.alreadyInState) return { ...written, cardsAffected: 0 };

  /*
   * ── The cards, without which PND does not actually stop money leaving ────────
   *
   * Blocking naira debits protects the wallet and does nothing about a virtual card that
   * is ALREADY funded: those dollars sit at the card issuer, and the customer can spend
   * them at any merchant in the world without a request ever reaching PulsePay. There is
   * no route to guard, so no middleware and no branch in `evaluateSpend` can help.
   *
   * 9PSB have confirmed enforcement is entirely ours, so nothing sits behind this. A PND
   * that leaves funded cards live stops the smaller half of the outflow and reports
   * success.
   *
   * ── WHY AFTER THE TRANSACTION, NOT INSIDE IT ────────────────────────────────
   *
   * Freezing calls the card issuer over the network. Holding open a transaction that has
   * already restricted the wallet, across a provider call that may hang, would put the
   * restriction itself at risk of rolling back — and the wallet restriction is the part
   * that must never fail. So the local lock commits first and the cards follow.
   *
   * The ordering is safe in the direction that matters: between the commit and the freeze
   * the customer can still spend an already-funded card, which is the situation that
   * existed for the whole time before PND was applied. Losing the freeze entirely is the
   * real risk, and `pndCardsNeedingFreeze` below makes it recoverable.
   */
  let cardsAffected = 0;
  try {
    const lifecycle = await import("./cards/lifecycle.js");
    if (args.restricted) {
      const results = await lifecycle.freezeAllCardsForUser({
        userId: args.userId,
        actorType: "ADMIN",
        actorId: args.actorId,
        reason: "PND",
        note: `Post No Debit: ${args.reason}`,
      });
      cardsAffected = results.length;
    } else {
      /*
       * Only cards frozen BY the PND are released.
       *
       * A card frozen for fraud, arrears, a device compromise or by the customer
       * themselves must stay frozen — lifting a compliance restriction is not a statement
       * about any of those, and a blanket unfreeze would quietly clear a fraud hold.
       */
      const { and: andOp, eq: eqOp } = await import("drizzle-orm");
      const { virtualCards } = await import("@workspace/db");
      const frozenByPnd = await db
        .select({ cardId: virtualCards.cardId })
        .from(virtualCards)
        .where(andOp(eqOp(virtualCards.userId, args.userId), eqOp(virtualCards.freezeReason, "PND")));

      for (const card of frozenByPnd) {
        try {
          await lifecycle.transition({
            cardId: card.cardId,
            action: "UNFREEZE",
            actorType: "ADMIN",
            actorId: args.actorId,
            // Required: PND is not a customer freeze, so the policy check would refuse it.
            // The override is the explicit statement that the restriction has been lifted.
            overridePolicy: true,
          });
          cardsAffected += 1;
        } catch (err) {
          console.error(
            `[PND] lifted for ${args.userId} but could not unfreeze ${card.cardId}: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  } catch (err) {
    /*
     * Swallowed, and loudly. The wallet restriction is committed and binding; a card
     * freeze that could not be applied must not make the admin's request look like it
     * failed and tempt them into retrying — a retry would hit `alreadyInState` and do
     * nothing at all. `pndCardsNeedingFreeze` is how this is found and fixed.
     */
    console.error(
      `[PND] ${args.restricted ? "applied" : "lifted"} for ${args.userId} but the card ` +
        `${args.restricted ? "freeze" : "unfreeze"} failed: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return { ...written, cardsAffected };
}

/**
 * Cards that are live on an account under PND.
 *
 * The reconciliation query for the gap above: if the freeze failed, or a card was created
 * before PND existed, or an issuer call was lost, this is how it is found. Non-empty means
 * a restricted customer can still spend, so it belongs on the compliance dashboard rather
 * than in a log line nobody tails.
 */
export async function pndCardsNeedingFreeze(limit = 200): Promise<
  Array<{ userId: string; cardId: string; status: string }>
> {
  const { virtualCards } = await import("@workspace/db");
  const { inArray } = await import("drizzle-orm");
  return db
    .select({
      userId: virtualCards.userId,
      cardId: virtualCards.cardId,
      status: virtualCards.status,
    })
    .from(virtualCards)
    .innerJoin(users, eq(users.id, virtualCards.userId))
    .where(
      and(
        isNotNull(users.pndRestrictedAt),
        inArray(virtualCards.status, ["active", "unfreeze_pending"]),
      ),
    )
    .limit(limit);
}

// ── The provider side ────────────────────────────────────────────────────────

export type RestrictionSyncOutcome =
  /** The provider applied it. */
  | { status: "synced"; note: string }
  /** Transient — try again later. */
  | { status: "retry"; error: string }
  /**
   * The provider does not need to be told, because enforcement is entirely ours.
   *
   * Distinct from `retry` (try again) and from a `failed` terminal state (a human must fix
   * something). This means the restriction is fully in force with nothing outstanding —
   * which is what 9PSB confirmed for PND.
   *
   * The distinction is operational, not cosmetic. An earlier draft returned `unsupported`
   * with "apply the restriction with 9PSB directly", which would have sent a compliance
   * officer to the bank on every single PND, for a control the bank does not hold.
   */
  | { status: "not_required"; note: string };

/**
 * What a provider adapter must implement to participate in restriction sync.
 *
 * An interface rather than a direct 9PSB call. Not because 9PSB might grow an endpoint —
 * they have told us they will not, PND is ours to enforce — but because PulsePay holds
 * customer money at more than one provider. A restriction mirrored only to the naira bank
 * would leave the card issuer untouched, and a PND'd customer could still spend a funded
 * USD card at any merchant in the world. That card freeze is handled explicitly by the
 * caller rather than by an adapter, since it is a local action, but the shape of this
 * interface is what keeps the question visible.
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
 * Reports `not_required`, on 9PSB's own instruction: money may arrive in the account and
 * preventing it leaving is PulsePay's job, with no endpoint to call.
 *
 * `change_wallet_status(SUSPENDED)` is the only account-level control they expose and it
 * is deliberately NOT used. Suspension stops inbound as well as outbound, so it would
 * stop the customer's salary arriving — disproportionate, and the exact opposite of what
 * PND means. Reaching for it is a compliance decision about a specific case, not a
 * fallback in a worker.
 */
export const psbRestrictionProvider: RestrictionProvider = {
  name: "psb",
  // False, and it is not a deficiency: 9PSB has told us restrictions are enforced our
  // side. Kept on the interface because a future provider may differ.
  supportsRestrictions: () => false,
  async applyRestriction() {
    return {
      status: "not_required",
      note:
        "9PSB enforce no debit-only restriction and have confirmed PND is enforced by PulsePay. " +
        "Inbound credits are held in escrow, wallet debits are refused, and the customer's cards " +
        "are frozen. Nothing is outstanding with the bank.",
    };
  },
  async liftRestriction() {
    return {
      status: "not_required",
      note: "PND is enforced by PulsePay, so lifting it needs no action at 9PSB.",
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
  /** Settled with nothing owed to the provider. See `not_required`. */
  notRequired: number;
}

/**
 * Push queued restrictions to their providers. Never throws.
 *
 * Claimed with `FOR UPDATE SKIP LOCKED` and the attempt counted in the same
 * statement, for the same reasons as the email outbox: two overlapping passes must not
 * both call the provider, and a process killed mid-call must not retry forever.
 */
export async function drainRestrictionSync(limit = 50): Promise<SyncStats> {
  const stats: SyncStats = { claimed: 0, synced: 0, retrying: 0, failed: 0, notRequired: 0 };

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
      /*
       * No adapter. Retried rather than settled, because this is OUR configuration gap and
       * a deploy can fix it — unlike `not_required`, which is a settled fact about the
       * provider. Settling it would discard the record that a restriction was never mirrored.
       */
      outcome = {
        status: "retry",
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

    if (outcome.status === "not_required") {
      /*
       * Terminal and SETTLED, not a failure and not an open item.
       *
       * The restriction is fully in force; the provider simply has no part to play.
       * `failed` would fill the queue an operator scans for real problems with rows that
       * can never succeed, and every PND would sit there looking broken — which is what
       * an earlier draft did by reporting `unsupported` with "contact 9PSB".
       *
       * `syncedAt` is stamped deliberately: this row is complete. Leaving it null would
       * make "restrictions not yet confirmed" a query that never empties.
       */
      stats.notRequired += 1;
      await db
        .update(complianceSyncLogs)
        .set({
          status: "not_required",
          syncedAt: new Date(),
          lastError: outcome.note.slice(0, 500),
          updatedAt: new Date(),
        })
        .where(eq(complianceSyncLogs.id, row.id))
        .catch(() => {});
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
      `${stats.retrying} retrying, ${stats.failed} failed, ${stats.notRequired} settled locally`,
  );
  return stats;
}
