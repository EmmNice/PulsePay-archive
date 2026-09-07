/**
 * Account deletion lifecycle tests.
 *
 * The behaviours worth protecting here are mostly refusals, because the previous
 * implementation's failure mode was doing too much:
 *
 *   • closure must not proceed while the account holds money
 *   • restriction must not delete financial records
 *   • an unconfigured retention period must NOT be read as "erase now"
 *   • restriction must be atomic, so an account cannot end up with its contact
 *     details erased and its sessions still live
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() { return testDb; },
  pool: {},
}));

const {
  applyRestriction,
  cancelDeletion,
  computeRetentionUntil,
  deletionBlockers,
  deletionStatus,
  processDeletionLifecycle,
  requestDeletion,
  retentionPolicy,
} = await import("../accountLifecycle");

const USER = "cust-1";

const RETENTION_VARS = [
  "RETENTION_FINANCIAL_RECORDS_MONTHS",
  "RETENTION_KYC_MONTHS",
  "RETENTION_SUPPORT_MONTHS",
  "RETENTION_SECURITY_AUDIT_MONTHS",
  "ACCOUNT_DELETION_GRACE_DAYS",
];

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY, email text, first_name text, last_name text, middle_name text,
      phone text, address text, profile_image_url text, password_hash text,
      transfer_pin_hash text, bound_device_id text,
      is_suspended boolean NOT NULL DEFAULT false, suspended_reason text,
      deletion_state varchar NOT NULL DEFAULT 'ACTIVE',
      deletion_requested_at timestamp, deletion_effective_at timestamp,
      retention_until timestamp, deletion_reason text, erased_at timestamp,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now(),
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT 0, currency text DEFAULT 'NGN',
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE bank_transfers (
      id serial PRIMARY KEY, user_id text NOT NULL, wallet_id integer,
      amount numeric(10,2) NOT NULL, status text NOT NULL DEFAULT 'pending',
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE active_sessions (
      id serial PRIMARY KEY, user_id text NOT NULL, session_token text,
      device_info text, ip_address text, created_at timestamp DEFAULT now()
    );
    CREATE TABLE sessions (sid text PRIMARY KEY, sess jsonb NOT NULL, expire timestamp NOT NULL);
    CREATE TABLE saved_beneficiaries (
      id serial PRIMARY KEY, user_id text NOT NULL, account_number text,
      account_name text, bank_code text, bank_name text, transfer_type text,
      last_used_at timestamp, use_count integer NOT NULL DEFAULT 1
    );
    CREATE TABLE password_reset_tokens (
      id serial PRIMARY KEY, user_id text NOT NULL, token text, used boolean DEFAULT false,
      expires_at timestamp
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY, from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL, type text NOT NULL,
      status text NOT NULL DEFAULT 'completed', created_at timestamp DEFAULT now(),
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
  `);
});

beforeEach(async () => {
  for (const v of RETENTION_VARS) delete process.env[v];
  await client.exec(`
    DELETE FROM transactions; DELETE FROM password_reset_tokens;
    DELETE FROM saved_beneficiaries; DELETE FROM sessions; DELETE FROM active_sessions;
    DELETE FROM bank_transfers; DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id, email, first_name, last_name, phone, address, password_hash, transfer_pin_hash)
      VALUES ('${USER}', 'ada@example.com', 'Ada', 'Obi', '08010000000', '12 Marina Road', 'hash', 'pinhash');
    INSERT INTO wallets (id, user_id, balance) VALUES (1, '${USER}', 0.00);
    SELECT setval('wallets_id_seq', 1);
  `);
});

afterAll(async () => {
  await client.close();
});

describe("closure is refused while it would strand money", () => {
  it("blocks closure when the wallet still holds a balance", async () => {
    await client.exec(`UPDATE wallets SET balance = 2500.00 WHERE user_id = '${USER}'`);
    const blockers = await deletionBlockers(USER);
    expect(blockers.map((b) => b.code)).toContain("BALANCE_REMAINING");
    // The amount is quoted so the customer knows what to withdraw.
    expect(blockers[0]!.message).toContain("2500.00");
  });

  it("blocks closure while a bank transfer is still being confirmed", async () => {
    // Closing now would leave a payout in flight against an account nobody can
    // sign into to resolve it.
    await client.exec(`
      INSERT INTO bank_transfers (user_id, wallet_id, amount, status)
      VALUES ('${USER}', 1, 1000.00, 'pending')
    `);
    const blockers = await deletionBlockers(USER);
    expect(blockers.map((b) => b.code)).toContain("TRANSFER_IN_FLIGHT");
  });

  it("allows closure on an empty, settled account", async () => {
    await client.exec(`
      INSERT INTO bank_transfers (user_id, wallet_id, amount, status)
      VALUES ('${USER}', 1, 1000.00, 'completed')
    `);
    expect(await deletionBlockers(USER)).toEqual([]);
  });
});

describe("the cancellation window", () => {
  it("schedules closure rather than performing it", async () => {
    const { effectiveAt } = await requestDeletion({ userId: USER, reason: "no longer needed" });
    const status = await deletionStatus(USER);

    expect(status.state).toBe("DELETION_REQUESTED");
    expect(status.canCancel).toBe(true);
    expect(effectiveAt.getTime()).toBeGreaterThan(Date.now());

    // Still signed-in-able: cancelling requires being able to sign in.
    const [row] = await client.query<any>(`SELECT password_hash, is_suspended FROM users WHERE id = '${USER}'`).then(r => r.rows);
    expect(row.password_hash).toBe("hash");
    expect(row.is_suspended).toBe(false);
  });

  it("is idempotent, so a second request does not extend or shorten the window", async () => {
    const first = await requestDeletion({ userId: USER });
    const second = await requestDeletion({ userId: USER });
    expect(second.alreadyRequested).toBe(true);
    expect(second.effectiveAt.getTime()).toBe(first.effectiveAt.getTime());
  });

  it("can be cancelled, returning the account to ACTIVE", async () => {
    await requestDeletion({ userId: USER });
    expect(await cancelDeletion(USER)).toBe(true);
    const status = await deletionStatus(USER);
    expect(status.state).toBe("ACTIVE");
    expect(status.requestedAt).toBeNull();
  });

  it("refuses to cancel when nothing is pending", async () => {
    expect(await cancelDeletion(USER)).toBe(false);
  });

  it("honours a configured window length", async () => {
    process.env.ACCOUNT_DELETION_GRACE_DAYS = "3";
    const { effectiveAt } = await requestDeletion({ userId: USER });
    const days = (effectiveAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(2.9);
    expect(days).toBeLessThan(3.1);
  });
});

describe("restriction withdraws access without destroying records", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, amount, type) VALUES (1, 500.00, 'airtime');
      INSERT INTO active_sessions (user_id, session_token) VALUES ('${USER}', 'tok-1');
      INSERT INTO sessions (sid, sess, expire) VALUES ('s1', '{"userId":"${USER}"}', now() + interval '1 day');
      INSERT INTO saved_beneficiaries (user_id, account_number, account_name) VALUES ('${USER}', '0123456789', 'Bola');
      INSERT INTO password_reset_tokens (user_id, token) VALUES ('${USER}', 'reset-tok');
    `);
  });

  it("keeps the financial ledger", async () => {
    // The whole reason the old hard delete was wrong: these rows are regulated
    // records, and a transfer's rows are shared with the counterparty.
    await applyRestriction(USER);
    const { rows } = await client.query<any>("SELECT count(*)::int AS n FROM transactions");
    expect(rows[0].n).toBe(1);
  });

  it("erases contact details and credentials", async () => {
    await applyRestriction(USER);
    const { rows } = await client.query<any>(`SELECT * FROM users WHERE id = '${USER}'`);
    const u = rows[0];
    expect(u.deletion_state).toBe("RESTRICTED");
    expect(u.phone).toBeNull();
    expect(u.address).toBeNull();
    expect(u.password_hash).toBeNull();
    expect(u.transfer_pin_hash).toBeNull();
    expect(u.is_suspended).toBe(true);
    // Tombstoned rather than nulled, so the row stays identifiable to an admin
    // investigating a historical transaction but cannot be mailed or signed into.
    expect(u.email).toBe(`deleted-${USER}@account.invalid`);
  });

  it("revokes every session", async () => {
    // Restriction that leaves a live session is not restriction.
    await applyRestriction(USER);
    const a = await client.query<any>("SELECT count(*)::int AS n FROM active_sessions");
    const b = await client.query<any>("SELECT count(*)::int AS n FROM sessions");
    expect(a.rows[0].n).toBe(0);
    expect(b.rows[0].n).toBe(0);
  });

  it("removes third-party bank details held only for convenience", async () => {
    await applyRestriction(USER);
    const { rows } = await client.query<any>("SELECT count(*)::int AS n FROM saved_beneficiaries");
    expect(rows[0].n).toBe(0);
  });
});

describe("retention periods are configuration, never a guess", () => {
  it("treats an unconfigured category as indefinite", async () => {
    // The safe default. A default of "2 years" would quietly begin destroying
    // regulated records on a schedule nobody chose.
    expect(computeRetentionUntil(new Date())).toBeNull();
  });

  it("computes the expiry from the longest retained category once configured", () => {
    process.env.RETENTION_FINANCIAL_RECORDS_MONTHS = "84";
    process.env.RETENTION_KYC_MONTHS = "60";
    process.env.RETENTION_SUPPORT_MONTHS = "24";
    process.env.RETENTION_SECURITY_AUDIT_MONTHS = "24";
    const from = new Date("2026-01-01T00:00:00Z");
    const until = computeRetentionUntil(from)!;
    expect(until.getUTCFullYear()).toBe(2033); // 84 months = 7 years
  });

  it("documents a basis for every category", () => {
    // A retention period with no stated reason cannot be reviewed by anyone.
    for (const c of retentionPolicy()) {
      expect(c.basis.length).toBeGreaterThan(10);
      expect(c.covers.length).toBeGreaterThan(0);
    }
  });

  it("erases contact data at restriction, since there is no basis to keep it", () => {
    const contact = retentionPolicy().find((c) => c.id === "contact_profile")!;
    expect(contact.erasedAtRestriction).toBe(true);
    expect(contact.basis).toMatch(/^none/);
  });
});

describe("the lifecycle cron", () => {
  it("restricts an account once its window has closed", async () => {
    await requestDeletion({ userId: USER });
    await client.exec(`UPDATE users SET deletion_effective_at = now() - interval '1 day' WHERE id = '${USER}'`);

    const result = await processDeletionLifecycle();
    expect(result.restricted).toBe(1);
    const { rows } = await client.query<any>(`SELECT deletion_state FROM users WHERE id = '${USER}'`);
    expect(rows[0].deletion_state).toBe("RESTRICTED");
  });

  it("leaves an account alone while it is still inside its window", async () => {
    await requestDeletion({ userId: USER });
    const result = await processDeletionLifecycle();
    expect(result.restricted).toBe(0);
    const { rows } = await client.query<any>(`SELECT deletion_state FROM users WHERE id = '${USER}'`);
    expect(rows[0].deletion_state).toBe("DELETION_REQUESTED");
  });

  it("never marks an account eligible for erasure while retention is indefinite", async () => {
    // NULL retention_until must not compare as due. This is the assertion that
    // stops an unconfigured deployment from deleting regulated records.
    await client.exec(`
      UPDATE users SET deletion_state = 'RESTRICTED', retention_until = NULL WHERE id = '${USER}'
    `);
    const result = await processDeletionLifecycle();
    expect(result.markedEligible).toBe(0);
    const { rows } = await client.query<any>(`SELECT deletion_state FROM users WHERE id = '${USER}'`);
    expect(rows[0].deletion_state).toBe("RESTRICTED");
  });

  it("marks an account eligible once a configured retention period has expired", async () => {
    await client.exec(`
      UPDATE users SET deletion_state = 'RESTRICTED', retention_until = now() - interval '1 day'
      WHERE id = '${USER}'
    `);
    const result = await processDeletionLifecycle();
    expect(result.markedEligible).toBe(1);
    const { rows } = await client.query<any>(`SELECT deletion_state, erased_at FROM users WHERE id = '${USER}'`);
    expect(rows[0].deletion_state).toBe("ELIGIBLE_FOR_ERASURE");
    // Eligible is not erased. Destroying financial records stays a deliberate act.
    expect(rows[0].erased_at).toBeNull();
  });

  it("does not erase anything, even when eligible", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, amount, type) VALUES (1, 500.00, 'airtime');
      UPDATE users SET deletion_state = 'RESTRICTED', retention_until = now() - interval '1 day'
      WHERE id = '${USER}';
    `);
    await processDeletionLifecycle();
    const { rows } = await client.query<any>("SELECT count(*)::int AS n FROM transactions");
    expect(rows[0].n).toBe(1);
  });
});
