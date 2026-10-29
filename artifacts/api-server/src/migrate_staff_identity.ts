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
      -- A developer/tester/demo staff account. Rehearses money workflows, never executes a real one.
      -- See admin/balanceAdjustment.ts for why this is a property of the ACTOR and not of the
      -- environment: NODE_ENV cannot tell a tester on staging apart from the owner on staging.
      is_test_actor boolean NOT NULL DEFAULT false,
      created_by_staff_id text,
      suspended_at timestamp,
      suspended_reason text,
      suspended_by text,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    `,
    `CREATE UNIQUE INDEX IF NOT EXISTS staff_accounts_staff_id_idx ON staff_accounts (staff_id);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS staff_accounts_email_idx ON staff_accounts (email);`,
    `CREATE INDEX IF NOT EXISTS staff_accounts_status_idx ON staff_accounts (status);`,
    // A profile photo customers see when this person answers them in support chat.
    `ALTER TABLE staff_accounts ADD COLUMN IF NOT EXISTS photo_url text;`,
    // The agent's photo, copied onto the chat when they take it over (customers never see staff ids).
    `ALTER TABLE IF EXISTS support_chat_sessions ADD COLUMN IF NOT EXISTS agent_photo_url text;`,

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
