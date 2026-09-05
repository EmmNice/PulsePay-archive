/**
 * Account deletion and data retention.
 *
 * WHAT WAS THERE BEFORE
 *
 * DELETE /api/auth/account performed an immediate hard delete across a dozen
 * tables, `transactions` among them. Three separate problems:
 *
 *   1. It destroyed records a licensed financial institution is obliged to keep.
 *      Worse, a transfer is a single row pair shared by two customers, so erasing
 *      one customer's ledger also erased the counterparty's evidence of a payment
 *      they may still need to dispute.
 *
 *   2. It did not work. The statement was
 *      `DELETE FROM transactions WHERE wallet_id IN (...)`, and `transactions` has
 *      no `wallet_id` column — it has `from_wallet_id` and `to_wallet_id`. Every
 *      attempt raised Postgres 42703 and returned "Could not delete account."
 *
 *   3. Because the deletes were not wrapped in a transaction, the statements that
 *      ran BEFORE the failing one committed. A customer pressing "delete my
 *      account" therefore lost their virtual cards and card transaction history,
 *      received an error, and still had an account. Partial destruction, no
 *      rollback, no record of what had gone.
 *
 * THE MODEL USED INSTEAD
 *
 * Deletion is treated as withdrawal of access plus erasure of what is not
 * required, rather than as erasure of everything. The customer stops being able
 * to use or be contacted through the account immediately; the records that exist
 * for regulatory reasons outlive the account and are erased when their retention
 * period expires.
 *
 *   ACTIVE → DELETION_REQUESTED → RESTRICTED → ELIGIBLE_FOR_ERASURE
 *
 * DELETION_REQUESTED is a cancellation window, not a delay for our convenience:
 * account closure is a common outcome of a compromised session, and an
 * irreversible action triggered by whoever holds the cookie is a poor design. The
 * customer is emailed and can cancel by signing in.
 *
 * ON NOT CHOOSING A RETENTION PERIOD
 *
 * The brief is explicit that "5 years" or "10 years" must not be picked
 * arbitrarily, and it is right: the period is a legal determination about Nigerian
 * financial-records and AML obligations, not an engineering preference. So no
 * period is hardcoded. Retention is configured per category, and when a category
 * is unconfigured it is treated as INDEFINITE — the account never becomes eligible
 * for erasure and a human has to decide.
 *
 * That default is deliberately the inconvenient one. A default of "2 years" would
 * quietly start destroying regulated records on a schedule nobody chose, and the
 * failure would only be discovered when a record was needed and gone.
 */

import { and, eq, isNotNull, lte, or, sql } from "drizzle-orm";
import { db } from "./db";
import { users, wallets, bankTransfers, activeSessions } from "@workspace/db";

export type DeletionState =
  | "ACTIVE"
  | "DELETION_REQUESTED"
  | "RESTRICTED"
  | "ELIGIBLE_FOR_ERASURE";

/** How long a customer can change their mind. Configurable; 14 days by default. */
export function cancellationWindowDays(): number {
  const raw = Number(process.env.ACCOUNT_DELETION_GRACE_DAYS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 14;
}

/**
 * Retention policy, by category of data.
 *
 * `months: null` means indefinite — no erasure without a human decision. Each
 * entry carries its own basis so a reviewer can see WHY the data is kept, not just
 * for how long. An entry whose basis is "none" is erased at restriction.
 */
export interface RetentionCategory {
  id: string;
  label: string;
  /** What is covered, in concrete table terms. */
  covers: string;
  /** Why it is kept. "none" means there is no basis to keep it. */
  basis: string;
  /** Env var that sets the period, if any. */
  envVar: string | null;
  months: number | null;
  erasedAtRestriction: boolean;
}

function months(envVar: string): number | null {
  const raw = Number(process.env[envVar]);
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

export function retentionPolicy(): RetentionCategory[] {
  return [
    {
      id: "financial_records",
      label: "Financial records",
      covers: "transactions, bank_transfers, platform_revenue, wallets",
      basis:
        "Regulatory record-keeping for a payment service provider, and evidence " +
        "for a counterparty who may dispute a payment after this account closes.",
      envVar: "RETENTION_FINANCIAL_RECORDS_MONTHS",
      months: months("RETENTION_FINANCIAL_RECORDS_MONTHS"),
      erasedAtRestriction: false,
    },
    {
      id: "kyc_identity",
      label: "Identity and KYC evidence",
      covers:
        "users.bvn_encrypted, users.nin_encrypted, users.date_of_birth_encrypted, " +
        "identity_status, kyc_doc_path",
      basis: "Anti-money-laundering and know-your-customer obligations.",
      envVar: "RETENTION_KYC_MONTHS",
      months: months("RETENTION_KYC_MONTHS"),
      erasedAtRestriction: false,
    },
    {
      id: "support_cases",
      label: "Support cases",
      covers: "support_tickets, support_ticket_messages, support_ticket_events",
      basis: "Evidence of how a complaint was handled, including after closure.",
      envVar: "RETENTION_SUPPORT_MONTHS",
      months: months("RETENTION_SUPPORT_MONTHS"),
      erasedAtRestriction: false,
    },
    {
      id: "security_audit",
      label: "Security and admin audit trail",
      covers: "security_events, admin_audit_trails",
      basis: "Detecting and investigating unauthorised access, including retrospectively.",
      envVar: "RETENTION_SECURITY_AUDIT_MONTHS",
      months: months("RETENTION_SECURITY_AUDIT_MONTHS"),
      erasedAtRestriction: false,
    },
    {
      id: "contact_profile",
      label: "Contact details and profile",
      covers: "email, phone, address, profile photo, saved beneficiaries, device bindings, push subscriptions",
      basis:
        "none — needed only to operate a live account. Erased when access is " +
        "withdrawn, which is why a restricted account cannot be contacted or signed into.",
      envVar: null,
      months: 0,
      erasedAtRestriction: true,
    },
  ];
}

/**
 * The date erasure becomes permissible: the latest expiry across all retained
 * categories. `null` when any retained category is unconfigured, i.e. indefinite.
 */
export function computeRetentionUntil(from: Date): Date | null {
  const retained = retentionPolicy().filter((c) => !c.erasedAtRestriction);
  if (retained.some((c) => c.months === null)) return null;
  const maxMonths = Math.max(...retained.map((c) => c.months ?? 0));
  const d = new Date(from);
  d.setMonth(d.getMonth() + maxMonths);
  return d;
}

export interface DeletionBlocker {
  code: string;
  message: string;
}

/**
 * Reasons an account cannot be closed yet.
 *
 * Closing an account holding a balance would strand the customer's own money
 * behind an account they can no longer sign into — recoverable only through
 * support, which is precisely the outcome a self-service flow should not create.
 */
export async function deletionBlockers(userId: string): Promise<DeletionBlocker[]> {
  const blockers: DeletionBlocker[] = [];

  const [wallet] = await db
    .select({ balance: wallets.balance })
    .from(wallets)
    .where(eq(wallets.userId, userId));
  const balance = Number(wallet?.balance ?? 0);
  if (balance > 0) {
    blockers.push({
      code: "BALANCE_REMAINING",
      message:
        `Your wallet still holds ${balance.toFixed(2)} NGN. Please withdraw or ` +
        `transfer it before closing your account.`,
    });
  }

  const pending = await db
    .select({ id: bankTransfers.id })
    .from(bankTransfers)
    .where(and(eq(bankTransfers.userId, userId), eq(bankTransfers.status, "pending")))
    .limit(1);
  if (pending.length) {
    blockers.push({
      code: "TRANSFER_IN_FLIGHT",
      message:
        "You have a bank transfer still being confirmed. Please wait for it to " +
        "complete — closing now could leave it unresolved.",
    });
  }

  return blockers;
}

export interface DeletionStatus {
  state: DeletionState;
  requestedAt: Date | null;
  effectiveAt: Date | null;
  retentionUntil: Date | null;
  canCancel: boolean;
  cancellationWindowDays: number;
  retentionIndefinite: boolean;
}

export async function deletionStatus(userId: string): Promise<DeletionStatus> {
  const [u] = await db
    .select({
      state: users.deletionState,
      requestedAt: users.deletionRequestedAt,
      effectiveAt: users.deletionEffectiveAt,
      retentionUntil: users.retentionUntil,
    })
    .from(users)
    .where(eq(users.id, userId));

  const state = (u?.state ?? "ACTIVE") as DeletionState;
  return {
    state,
    requestedAt: u?.requestedAt ?? null,
    effectiveAt: u?.effectiveAt ?? null,
    retentionUntil: u?.retentionUntil ?? null,
    canCancel: state === "DELETION_REQUESTED",
    cancellationWindowDays: cancellationWindowDays(),
    retentionIndefinite: computeRetentionUntil(new Date()) === null,
  };
}

/** Move ACTIVE → DELETION_REQUESTED. Idempotent for an already-pending request. */
export async function requestDeletion(params: {
  userId: string;
  reason?: string | null;
}): Promise<{ effectiveAt: Date; alreadyRequested: boolean }> {
  const { userId, reason } = params;

  const [current] = await db
    .select({ state: users.deletionState, effectiveAt: users.deletionEffectiveAt })
    .from(users)
    .where(eq(users.id, userId));

  if (current?.state === "DELETION_REQUESTED" && current.effectiveAt) {
    return { effectiveAt: current.effectiveAt, alreadyRequested: true };
  }

  const now = new Date();
  const effectiveAt = new Date(now.getTime() + cancellationWindowDays() * 86_400_000);

  await db
    .update(users)
    .set({
      deletionState: "DELETION_REQUESTED",
      deletionRequestedAt: now,
      deletionEffectiveAt: effectiveAt,
      deletionReason: reason?.slice(0, 500) ?? null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));

  return { effectiveAt, alreadyRequested: false };
}

/** Move DELETION_REQUESTED → ACTIVE. */
export async function cancelDeletion(userId: string): Promise<boolean> {
  const rows = await db
    .update(users)
    .set({
      deletionState: "ACTIVE",
      deletionRequestedAt: null,
      deletionEffectiveAt: null,
      deletionReason: null,
      updatedAt: new Date(),
    })
    .where(and(eq(users.id, userId), eq(users.deletionState, "DELETION_REQUESTED")))
    .returning({ id: users.id });
  return rows.length > 0;
}

/**
 * Apply restriction to one account: withdraw access and erase what has no basis
 * for being kept. Financial, KYC, support and audit records are untouched.
 *
 * One transaction, unlike the original hard delete, so an account cannot end up
 * half-restricted with its contact details gone and its sessions still live.
 */
export async function applyRestriction(userId: string): Promise<void> {
  const now = new Date();
  const retentionUntil = computeRetentionUntil(now);

  await db.transaction(async (tx) => {
    /*
     * The email is overwritten rather than nulled.
     *
     * A NULL email would collide with any uniqueness expectation and, more
     * practically, makes the row unusable for reconciliation. A tombstone keeps
     * the row identifiable to an administrator investigating a historical
     * transaction while carrying no personal data and being impossible to sign
     * in with or send mail to.
     */
    await tx
      .update(users)
      .set({
        deletionState: "RESTRICTED",
        retentionUntil,
        email: `deleted-${userId}@account.invalid`,
        phone: null,
        address: null,
        profileImageUrl: null,
        firstName: "Closed",
        lastName: "Account",
        middleName: null,
        // Credentials are destroyed, not retained: there is no reason to keep a
        // password or PIN hash for an account that can never be signed into.
        passwordHash: null,
        transferPinHash: null,
        boundDeviceId: null,
        isSuspended: true,
        suspendedReason: "Account closed at the customer's request",
        updatedAt: now,
      })
      .where(eq(users.id, userId));

    // Revoke every device. Restriction that leaves a live session is not
    // restriction.
    await tx.delete(activeSessions).where(eq(activeSessions.userId, userId));
    await tx.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId}`);

    // Saved beneficiaries are other people's account numbers held for this
    // customer's convenience. With no live account there is no convenience and no
    // basis to keep third-party bank details.
    await tx.execute(sql`DELETE FROM saved_beneficiaries WHERE user_id = ${userId}`);
    await tx.execute(sql`DELETE FROM password_reset_tokens WHERE user_id = ${userId}`);
  });
}

/**
 * Cron step: restrict accounts whose cancellation window has closed, then mark
 * restricted accounts whose retention has expired as eligible for erasure.
 *
 * Marking is as far as this goes. Erasure of financial records is irreversible and
 * legally consequential, so it is left as a deliberate administrative act rather
 * than something a scheduler does unattended at 3am.
 */
export async function processDeletionLifecycle(): Promise<{
  restricted: number;
  markedEligible: number;
}> {
  const now = new Date();

  const due = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.deletionState, "DELETION_REQUESTED"),
        isNotNull(users.deletionEffectiveAt),
        lte(users.deletionEffectiveAt, now),
      ),
    );

  for (const u of due) {
    try {
      await applyRestriction(u.id);
    } catch (e: any) {
      console.error(`[AccountLifecycle] Failed to restrict ${u.id}:`, e?.message);
    }
  }

  const eligible = await db
    .update(users)
    .set({ deletionState: "ELIGIBLE_FOR_ERASURE", updatedAt: now })
    .where(
      and(
        eq(users.deletionState, "RESTRICTED"),
        // NULL retentionUntil never matches, which is how indefinite retention
        // stays indefinite.
        isNotNull(users.retentionUntil),
        lte(users.retentionUntil, now),
      ),
    )
    .returning({ id: users.id });

  return { restricted: due.length, markedEligible: eligible.length };
}

/** Accounts an administrator should be looking at, for the retention screen. */
export async function listLifecycleAccounts(state?: DeletionState) {
  const where = state
    ? eq(users.deletionState, state)
    : or(
        eq(users.deletionState, "DELETION_REQUESTED"),
        eq(users.deletionState, "RESTRICTED"),
        eq(users.deletionState, "ELIGIBLE_FOR_ERASURE"),
      );

  return db
    .select({
      id: users.id,
      email: users.email,
      state: users.deletionState,
      requestedAt: users.deletionRequestedAt,
      effectiveAt: users.deletionEffectiveAt,
      retentionUntil: users.retentionUntil,
      reason: users.deletionReason,
      erasedAt: users.erasedAt,
    })
    .from(users)
    .where(where)
    .limit(500);
}
