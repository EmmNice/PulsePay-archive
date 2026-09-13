/**
 * Data access for the standalone staff identity.
 *
 * Everything a staff member IS lives here, and nothing here touches `users`. Account lookup,
 * password verification, role reads, status changes, the OTP store, the super-admin count that the
 * escalation guards need, and the passkey store adapter — all keyed on `staff_accounts.id`. There
 * is no join to the customer table anywhere in this file, by design: the isolation the overhaul
 * requires is only real if the code cannot reach across even when it would be convenient.
 */
import bcrypt from "bcryptjs";
import { and, count, eq, isNull, sql } from "drizzle-orm";

import {
  staffAccounts,
  staffWebauthnCredentials,
  staffWebauthnChallenges,
  type StaffAccount,
} from "@workspace/db";

import { db } from "../db";
import { generateStaffId } from "../admin/staffId";
import { normaliseRoles, type StaffRole } from "./staffPermissions";
import type { StaffChallengePurpose, StaffCredentialRecord, StaffWebauthnStore } from "./staffWebauthn";

const BCRYPT_ROUNDS = 12;

export type StaffStatus = "INVITED" | "ACTIVE" | "SUSPENDED";

/** The safe projection of a staff account — never includes the password hash or OTP material. */
export interface StaffIdentity {
  id: string;
  staffId: string;
  email: string;
  fullName: string;
  department: string;
  status: StaffStatus;
  roles: StaffRole[];
  lastLoginAt: Date | null;
  createdAt: Date | null;
}

/**
 * The single console-access decision, kept pure so it is testable and used everywhere.
 *
 * `status` is authoritative: only ACTIVE may reach the console. INVITED has no password yet;
 * SUSPENDED has been revoked. The staff gate (PR 3) calls this on every request AFTER re-reading
 * the row from the database, which is what makes suspension take effect immediately rather than on
 * the next login.
 */
export type StaffAccessDecision =
  | { ok: true }
  | { ok: false; code: "STAFF_SUSPENDED" | "STAFF_NOT_ACTIVE" | "STAFF_UNKNOWN"; message: string };

export function staffConsoleAccess(account: { status?: string | null } | null | undefined): StaffAccessDecision {
  if (!account) return { ok: false, code: "STAFF_UNKNOWN", message: "No staff account." };
  if (account.status === "ACTIVE") return { ok: true };
  if (account.status === "SUSPENDED") {
    return { ok: false, code: "STAFF_SUSPENDED", message: "This staff account is suspended." };
  }
  return { ok: false, code: "STAFF_NOT_ACTIVE", message: "This staff account is not active." };
}

export function toStaffIdentity(row: StaffAccount): StaffIdentity {
  return {
    id: row.id,
    staffId: row.staffId,
    email: row.email,
    fullName: row.fullName,
    department: row.department,
    status: row.status as StaffStatus,
    roles: normaliseRoles(row.roles),
    lastLoginAt: (row.lastLoginAt as Date | null) ?? null,
    createdAt: (row.createdAt as Date | null) ?? null,
  };
}

export function normaliseEmail(raw: unknown): string {
  return String(raw ?? "").trim().toLowerCase();
}

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

export async function verifyPassword(plain: string, hash: string | null | undefined): Promise<boolean> {
  if (!hash) return false;
  return bcrypt.compare(plain, hash);
}

export async function getStaffAccountById(id: string): Promise<StaffAccount | null> {
  if (!id) return null;
  const rows = await db.select().from(staffAccounts).where(eq(staffAccounts.id, id));
  return rows[0] ?? null;
}

export async function getStaffAccountByEmail(email: string): Promise<StaffAccount | null> {
  const normalised = normaliseEmail(email);
  if (!normalised) return null;
  const rows = await db.select().from(staffAccounts).where(eq(staffAccounts.email, normalised));
  return rows[0] ?? null;
}

export async function getStaffAccountByStaffId(staffId: string): Promise<StaffAccount | null> {
  if (!staffId) return null;
  const rows = await db.select().from(staffAccounts).where(eq(staffAccounts.staffId, staffId));
  return rows[0] ?? null;
}

/** Every staff id ever issued, so a fresh allocation cannot collide with a live or retired one. */
async function takenStaffIds(): Promise<Set<string>> {
  const taken = new Set<string>();
  const rows = await db.select({ staffId: staffAccounts.staffId }).from(staffAccounts);
  for (const r of rows) if (r.staffId) taken.add(String(r.staffId));
  return taken;
}

export interface CreateStaffInput {
  email: string;
  fullName: string;
  department: string;
  roles: StaffRole[];
  /** When provided the account is created ACTIVE with a usable password; otherwise INVITED. */
  password?: string;
  createdByStaffId?: string | null;
  status?: StaffStatus;
}

/**
 * Create a staff account.
 *
 * Allocates a `PP0234` staff id against every id already issued. Retries once on the unique-index
 * collision that two simultaneous creations could produce — the loser draws again rather than
 * sharing an identity.
 */
export async function createStaffAccount(input: CreateStaffInput): Promise<StaffAccount> {
  const email = normaliseEmail(input.email);
  const passwordHash = input.password ? await hashPassword(input.password) : null;
  const status: StaffStatus = input.status ?? (passwordHash ? "ACTIVE" : "INVITED");

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const staffId = generateStaffId(await takenStaffIds());
    try {
      const rows = await db
        .insert(staffAccounts)
        .values({
          staffId,
          email,
          fullName: input.fullName,
          department: input.department,
          roles: input.roles,
          passwordHash,
          passwordSetAt: passwordHash ? new Date() : null,
          status,
          createdByStaffId: input.createdByStaffId ?? null,
        })
        .returning();
      return rows[0];
    } catch (err: any) {
      // Collided on staff_id — draw again. Any other constraint (duplicate email) is the caller's.
      if (attempt < 2 && String(err?.message ?? "").includes("staff_accounts_staff_id_idx")) continue;
      throw err;
    }
  }
  throw new Error("Could not allocate a unique staff id after several attempts.");
}

/** Set the password and, unless told otherwise, activate the account (invite acceptance). */
export async function setStaffPassword(
  id: string,
  plain: string,
  opts: { activate?: boolean } = { activate: true },
): Promise<void> {
  const passwordHash = await hashPassword(plain);
  await db
    .update(staffAccounts)
    .set({
      passwordHash,
      passwordSetAt: new Date(),
      ...(opts.activate ? { status: "ACTIVE" as const } : {}),
      updatedAt: new Date(),
    })
    .where(eq(staffAccounts.id, id));
}

export async function setStaffStatus(
  id: string,
  status: StaffStatus,
  opts: { reason?: string | null; byStaffId?: string | null } = {},
): Promise<void> {
  await db
    .update(staffAccounts)
    .set({
      status,
      suspendedAt: status === "SUSPENDED" ? new Date() : null,
      suspendedReason: status === "SUSPENDED" ? (opts.reason ?? null) : null,
      suspendedBy: status === "SUSPENDED" ? (opts.byStaffId ?? null) : null,
      updatedAt: new Date(),
    })
    .where(eq(staffAccounts.id, id));
}

export async function setStaffRoles(id: string, roles: StaffRole[]): Promise<void> {
  await db
    .update(staffAccounts)
    .set({ roles, updatedAt: new Date() })
    .where(eq(staffAccounts.id, id));
}

/** Update the staffing name and/or department. Neither touches privilege (that is `roles`). */
export async function setStaffProfile(
  id: string,
  changes: { fullName?: string; department?: string },
): Promise<void> {
  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (typeof changes.fullName === "string") patch.fullName = changes.fullName;
  if (typeof changes.department === "string") patch.department = changes.department;
  await db.update(staffAccounts).set(patch as any).where(eq(staffAccounts.id, id));
}

export async function recordStaffLogin(id: string): Promise<void> {
  await db
    .update(staffAccounts)
    .set({ lastLoginAt: new Date(), updatedAt: new Date() })
    .where(eq(staffAccounts.id, id));
}

/** Fix the staffing name on first successful sign-in, if it is not already locked. */
export async function lockStaffNameOnFirstSignIn(id: string): Promise<void> {
  await db
    .update(staffAccounts)
    .set({ nameLockedAt: new Date() })
    .where(and(eq(staffAccounts.id, id), isNull(staffAccounts.nameLockedAt)));
}

/**
 * How many ACTIVE super-admins exist, EXCLUDING one account.
 *
 * The escalation guards need this to refuse demoting or suspending the last one. Counted from the
 * `roles` array with a JSONB containment test, so it reflects the single source of truth.
 */
export async function countOtherActiveSuperAdmins(excludeId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(staffAccounts)
    .where(
      and(
        eq(staffAccounts.status, "ACTIVE"),
        sql`${staffAccounts.roles} @> '["super_admin"]'::jsonb`,
        sql`${staffAccounts.id} <> ${excludeId}`,
      ),
    );
  return Number(rows[0]?.n ?? 0);
}

/* ── Email OTP store (durable across restarts, hash only) ─────────────────────── */

export async function setStaffOtp(id: string, codeHash: string, expiresAt: Date): Promise<void> {
  await db
    .update(staffAccounts)
    .set({ otpHash: codeHash, otpExpiresAt: expiresAt, otpAttempts: 0, updatedAt: new Date() })
    .where(eq(staffAccounts.id, id));
}

export async function readStaffOtp(id: string): Promise<{ hash: string; expiresAt: Date; attempts: number } | null> {
  const row = await getStaffAccountById(id);
  if (!row?.otpHash || !row.otpExpiresAt) return null;
  return { hash: row.otpHash, expiresAt: row.otpExpiresAt as Date, attempts: row.otpAttempts ?? 0 };
}

export async function incrementStaffOtpAttempts(id: string): Promise<number> {
  const rows = await db
    .update(staffAccounts)
    .set({ otpAttempts: sql`${staffAccounts.otpAttempts} + 1` })
    .where(eq(staffAccounts.id, id))
    .returning({ attempts: staffAccounts.otpAttempts });
  return Number(rows[0]?.attempts ?? 0);
}

export async function clearStaffOtp(id: string): Promise<void> {
  await db
    .update(staffAccounts)
    .set({ otpHash: null, otpExpiresAt: null, otpAttempts: 0, updatedAt: new Date() })
    .where(eq(staffAccounts.id, id));
}

/* ── Passkey store adapter (drizzle-backed implementation of StaffWebauthnStore) ── */

export const staffWebauthnDbStore: StaffWebauthnStore = {
  async listCredentials(staffAccountId: string): Promise<StaffCredentialRecord[]> {
    const rows = await db
      .select()
      .from(staffWebauthnCredentials)
      .where(
        and(
          eq(staffWebauthnCredentials.staffAccountId, staffAccountId),
          isNull(staffWebauthnCredentials.revokedAt),
        ),
      );
    return rows.map((r) => ({
      id: r.id,
      staffAccountId: r.staffAccountId,
      credentialId: r.credentialId,
      publicKey: r.publicKey,
      counter: r.counter,
      deviceLabel: r.deviceLabel,
      createdAt: r.createdAt as Date | null,
      lastUsedAt: r.lastUsedAt as Date | null,
    }));
  },

  async findCredential(staffAccountId: string, credentialId: string): Promise<StaffCredentialRecord | null> {
    const rows = await db
      .select()
      .from(staffWebauthnCredentials)
      .where(
        and(
          eq(staffWebauthnCredentials.staffAccountId, staffAccountId),
          eq(staffWebauthnCredentials.credentialId, credentialId),
          isNull(staffWebauthnCredentials.revokedAt),
        ),
      );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      staffAccountId: r.staffAccountId,
      credentialId: r.credentialId,
      publicKey: r.publicKey,
      counter: r.counter,
      deviceLabel: r.deviceLabel,
      createdAt: r.createdAt as Date | null,
      lastUsedAt: r.lastUsedAt as Date | null,
    };
  },

  async insertCredential(input): Promise<number> {
    const rows = await db
      .insert(staffWebauthnCredentials)
      .values({
        staffAccountId: input.staffAccountId,
        credentialId: input.credentialId,
        publicKey: input.publicKey,
        counter: input.counter,
        deviceLabel: input.deviceLabel,
        createdAt: input.createdAt,
      })
      .returning({ id: staffWebauthnCredentials.id });
    return rows[0].id;
  },

  async touchCredential(id: number, counter: number, now: Date): Promise<void> {
    await db
      .update(staffWebauthnCredentials)
      .set({ counter, lastUsedAt: now })
      .where(eq(staffWebauthnCredentials.id, id));
  },

  async revokeCredential(staffAccountId: string, id: number, now: Date): Promise<boolean> {
    const rows = await db
      .update(staffWebauthnCredentials)
      .set({ revokedAt: now })
      .where(
        and(
          eq(staffWebauthnCredentials.id, id),
          eq(staffWebauthnCredentials.staffAccountId, staffAccountId),
          isNull(staffWebauthnCredentials.revokedAt),
        ),
      )
      .returning({ id: staffWebauthnCredentials.id });
    return rows.length > 0;
  },

  async saveChallenge(input): Promise<void> {
    await db.insert(staffWebauthnChallenges).values({
      staffAccountId: input.staffAccountId,
      purpose: input.purpose,
      challenge: input.challenge,
      expiresAt: input.expiresAt,
    });
  },

  async takeChallenge(staffAccountId: string, purpose: StaffChallengePurpose, now: Date): Promise<string | null> {
    // Consume the most recent unexpired, unconsumed challenge for this purpose exactly once.
    const rows = await db
      .select()
      .from(staffWebauthnChallenges)
      .where(
        and(
          eq(staffWebauthnChallenges.staffAccountId, staffAccountId),
          eq(staffWebauthnChallenges.purpose, purpose),
          isNull(staffWebauthnChallenges.consumedAt),
        ),
      );
    const usable = rows
      .filter((r) => (r.expiresAt as Date).getTime() > now.getTime())
      .sort((a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime())[0];
    if (!usable) return null;
    const claimed = await db
      .update(staffWebauthnChallenges)
      .set({ consumedAt: now })
      .where(and(eq(staffWebauthnChallenges.id, usable.id), isNull(staffWebauthnChallenges.consumedAt)))
      .returning({ challenge: staffWebauthnChallenges.challenge });
    return claimed[0]?.challenge ?? null;
  },
};
