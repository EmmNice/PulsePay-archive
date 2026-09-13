/**
 * The standalone staff identity — tables, and the first super-admin.
 * ─────────────────────────────────────────────────────────────────────────────
 * Creates `staff_accounts` and its satellites (`staff_webauthn_credentials`,
 * `staff_webauthn_challenges`, `staff_invites`, `staff_audit_logs`). None of them reference
 * `users`: a staff account is not a customer, so there is deliberately no `user_id` column and no
 * foreign key across the boundary.
 *
 * ## Idempotent, like every migration here
 *
 * `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` throughout, so running it on every
 * boot does nothing after the first time.
 *
 * ## The bootstrap is the interesting half
 *
 * A brand-new staff table has nobody in it, and the console is now reachable only by a staff
 * account — so without a seed there is no way to sign in and create the first one. `STAFF_BOOTSTRAP_EMAIL`
 * closes that gap: if it is set and no staff account exists for it, one is created as a super-admin.
 *
 *   - with `STAFF_BOOTSTRAP_PASSWORD` set → created ACTIVE with that password, ready to sign in;
 *   - without it → created INVITED, and a super-admin invite must set the password (PR 2).
 *
 * The seed is a one-time event: once the account exists the block is skipped, so leaving the env
 * vars in place is harmless. It creates NOTHING on the customer side — no wallet, no KYC, no
 * `users` row — which is the entire point.
 */
import { pool } from "./db";
import {
  createStaffAccount,
  getStaffAccountByEmail,
  normaliseEmail,
} from "./staff/staffAccounts";

export function staffIdentityCommands(): string[] {
  return [
    `
    CREATE TABLE IF NOT EXISTS staff_accounts (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      staff_id text NOT NULL,
      email text NOT NULL,
      full_name text NOT NULL,
      password_hash text,
      department text NOT NULL DEFAULT 'UNASSIGNED',
      status text NOT NULL DEFAULT 'INVITED',
      roles jsonb NOT NULL DEFAULT '[]'::jsonb,
      otp_hash text,
      otp_expires_at timestamp,
      otp_attempts integer NOT NULL DEFAULT 0,
      last_login_at timestamp,
      password_set_at timestamp,
      name_locked_at timestamp,
      created_by_staff_id text,
      suspended_at timestamp,
      suspended_reason text,
      suspended_by text,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    `,
    `CREATE UNIQUE INDEX IF NOT EXISTS staff_accounts_staff_id_idx ON staff_accounts (staff_id);`,
    // Case-insensitive uniqueness is enforced by storing the address already lower-cased; the
    // unique index then guarantees one row per address.
    `CREATE UNIQUE INDEX IF NOT EXISTS staff_accounts_email_idx ON staff_accounts (email);`,
    `CREATE INDEX IF NOT EXISTS staff_accounts_status_idx ON staff_accounts (status);`,

    `
    CREATE TABLE IF NOT EXISTS staff_webauthn_credentials (
      id serial PRIMARY KEY,
      staff_account_id varchar NOT NULL,
      credential_id text NOT NULL,
      public_key text NOT NULL,
      counter integer NOT NULL DEFAULT 0,
      device_label text,
      created_at timestamp NOT NULL DEFAULT now(),
      last_used_at timestamp,
      revoked_at timestamp
    );
    `,
    `CREATE UNIQUE INDEX IF NOT EXISTS staff_webauthn_credentials_cred_idx ON staff_webauthn_credentials (credential_id);`,
    `CREATE INDEX IF NOT EXISTS staff_webauthn_credentials_acct_idx ON staff_webauthn_credentials (staff_account_id);`,

    `
    CREATE TABLE IF NOT EXISTS staff_webauthn_challenges (
      id serial PRIMARY KEY,
      staff_account_id varchar NOT NULL,
      purpose text NOT NULL,
      challenge text NOT NULL,
      expires_at timestamp NOT NULL,
      consumed_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
    `,
    `CREATE INDEX IF NOT EXISTS staff_webauthn_challenges_acct_idx ON staff_webauthn_challenges (staff_account_id, purpose);`,

    `
    CREATE TABLE IF NOT EXISTS staff_invites (
      id serial PRIMARY KEY,
      email text NOT NULL,
      token_hash text NOT NULL,
      roles jsonb NOT NULL DEFAULT '[]'::jsonb,
      department text NOT NULL,
      full_name text NOT NULL,
      invited_by_staff_id text,
      expires_at timestamp NOT NULL,
      accepted_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
    `,
    `CREATE UNIQUE INDEX IF NOT EXISTS staff_invites_token_hash_idx ON staff_invites (token_hash);`,
    `CREATE INDEX IF NOT EXISTS staff_invites_email_idx ON staff_invites (email);`,

    `
    CREATE TABLE IF NOT EXISTS staff_audit_logs (
      id serial PRIMARY KEY,
      log_id varchar NOT NULL DEFAULT gen_random_uuid(),
      actor_staff_id text,
      action text NOT NULL,
      target_type text,
      target_id text,
      metadata jsonb,
      ip_address text,
      created_at timestamp NOT NULL DEFAULT now()
    );
    `,
    `CREATE INDEX IF NOT EXISTS staff_audit_logs_actor_idx ON staff_audit_logs (actor_staff_id, created_at);`,
  ];
}

export interface StaffIdentityMigrationResult {
  tablesEnsured: number;
  bootstrapped: "created_active" | "created_invited" | "already_exists" | "not_configured";
}

export async function runStaffIdentityMigration(): Promise<StaffIdentityMigrationResult> {
  const commands = staffIdentityCommands();
  for (const sql of commands) {
    await pool.query(sql);
  }

  const bootstrapped = await bootstrapFirstSuperAdmin();
  console.log(`[StaffIdentity] tables ensured; bootstrap: ${bootstrapped}`);
  return { tablesEnsured: commands.length, bootstrapped };
}

/**
 * Seed the first super-admin from the environment, once.
 *
 * Returns what it did so the boot log is honest about whether a seed happened. Failure is
 * swallowed and logged rather than crashing the boot — a mistyped bootstrap variable must not take
 * the platform down, and every other route to a super-admin (an existing account, a future invite)
 * is unaffected by this block not running.
 */
async function bootstrapFirstSuperAdmin(): Promise<StaffIdentityMigrationResult["bootstrapped"]> {
  const email = normaliseEmail(process.env.STAFF_BOOTSTRAP_EMAIL);
  if (!email) return "not_configured";

  try {
    const existing = await getStaffAccountByEmail(email);
    if (existing) return "already_exists";

    const password = process.env.STAFF_BOOTSTRAP_PASSWORD;
    const fullName = (process.env.STAFF_BOOTSTRAP_NAME ?? "").trim() || email.split("@")[0] || "Super Admin";

    if (password && password.length >= 8) {
      await createStaffAccount({
        email,
        fullName,
        department: "EXECUTIVE",
        roles: ["super_admin"],
        password,
        status: "ACTIVE",
      });
      console.log(`[StaffIdentity] bootstrapped ACTIVE super-admin ${email}`);
      return "created_active";
    }

    await createStaffAccount({
      email,
      fullName,
      department: "EXECUTIVE",
      roles: ["super_admin"],
      status: "INVITED",
    });
    console.log(
      `[StaffIdentity] bootstrapped INVITED super-admin ${email} — set STAFF_BOOTSTRAP_PASSWORD ` +
        `(>=8 chars) or send a super-admin invite to give it a password.`,
    );
    return "created_invited";
  } catch (err: any) {
    console.error(`[StaffIdentity] bootstrap failed for ${email}: ${err?.message}`);
    return "not_configured";
  }
}
