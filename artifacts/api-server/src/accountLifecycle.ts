import { and, eq, isNotNull, lte, or, sql } from "drizzle-orm";
import { db } from "./db";
import { users, wallets, bankTransfers, activeSessions } from "@workspace/db";
import { eraseBiometricsForClosure } from "./identity/identityRetention";

export type DeletionState =
  | "ACTIVE"
  | "DELETION_REQUESTED"
  | "RESTRICTED"
  | "ELIGIBLE_FOR_ERASURE";

export function cancellationWindowDays(): number {
  const raw = Number(process.env.ACCOUNT_DELETION_GRACE_DAYS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 14;
}

export interface RetentionCategory {
  id: string;
  label: string;
  covers: string;
  basis: string;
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
        "identity_status, kyc_doc_path, identity_records, identity_verification_events, " +
        "identity_correction_requests",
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
      covers: "security_events, admin_audit_trails, identity_access_logs (purged after IDENTITY_ACCESS_LOG_RETENTION_DAYS)",
      basis: "Detecting and investigating unauthorised access, including retrospectively.",
      envVar: "RETENTION_SECURITY_AUDIT_MONTHS",
      months: months("RETENTION_SECURITY_AUDIT_MONTHS"),
      erasedAtRestriction: false,
    },
    {
      id: "biometric",
      label: "Biometric data",
      covers:
        "facial_enrollments (provider reference image marked for deletion at the provider), " +
        "open facial_verification_sessions, biometric consent (withdrawn, record kept), " +
        "users.face_template_*",
      basis:
        "none after closure — biometric data is held on the customer's consent to secure a live " +
        "account. Erased when access is withdrawn. Consent records themselves are kept as evidence.",
      envVar: null,
      months: 0,
      erasedAtRestriction: true,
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

export async function applyRestriction(userId: string): Promise<void> {
  const now = new Date();
  const retentionUntil = computeRetentionUntil(now);

  await db.transaction(async (tx) => {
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
        passwordHash: null,
        transferPinHash: null,
        boundDeviceId: null,
        isSuspended: true,
        suspendedReason: "Account closed at the customer's request",
        updatedAt: now,
      })
      .where(eq(users.id, userId));

    await tx.delete(activeSessions).where(eq(activeSessions.userId, userId));
    await tx.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId}`);

    await tx.execute(sql`DELETE FROM saved_beneficiaries WHERE user_id = ${userId}`);
    await tx.execute(sql`DELETE FROM password_reset_tokens WHERE user_id = ${userId}`);

    // Biometric data is held on consent; with the account closed there is no basis to keep it.
    await eraseBiometricsForClosure(tx as any, userId, now);
  });
}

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
        isNotNull(users.retentionUntil),
        lte(users.retentionUntil, now),
      ),
    )
    .returning({ id: users.id });

  return { restricted: due.length, markedEligible: eligible.length };
}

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
