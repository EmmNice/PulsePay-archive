import type { Server } from "node:http";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 9PSB approval → Identity Vault, end to end over a real socket.
 *
 * The real webhook pipeline (Basic-auth check, receipt log, idempotency mutex, upgrade_status
 * re-confirmation, applyAccountUpgrade) runs against PGlite with the real identity DDL. Only 9PSB's
 * upgrade_status HTTP call is stubbed — that is 9PSB's answer, which a test has to choose.
 *
 * What is proven: a vault record exists ONLY after an authenticated, re-confirmed 9PSB approval;
 * submissions, pending, declines, unauthenticated posts and replays never create one; repeated
 * deliveries and webhook + reconciler overlap create exactly one record and one history row; a
 * declined customer can resubmit and is then approved cleanly.
 */

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_WEBHOOK_USERNAME = "pulsepay-psb-webhook";
process.env.PSB_WEBHOOK_PASSWORD = "correct-horse-battery-staple";
delete process.env.IDENTITY_INDEX_KEY;

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../../rateLimitStore.js", () => ({ sharedRateLimitStore: () => undefined }));
const stub = vi.hoisted(() => ({ statusResponse: null as unknown }));
vi.mock("../../psb-waas", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, upgradeStatus: async () => stub.statusResponse, psbWaasEnabled: true };
});
vi.mock("../../cards/kycSync", () => ({
  enqueueCardKycSync: async () => {},
  enqueueCardKycSyncStrict: async () => {},
  retryCardKycNow: async () => {},
  reviveSkippedCardKycSync: async () => 0,
}));
vi.mock("../../compliance", () => ({ applyComplianceRisk: async () => {} }));

const { IDENTITY_VAULT_DDL } = await import("../../migrate_identity_vault");
const { handleInboundWebhook } = await import("../../webhooks/handleInboundWebhook.js");
const { PsbInboundWebhook } = await import("../../webhooks/PsbInboundWebhook.js");
const { reconcilePendingUpgrades } = await import("../../kycUpgradeReconciler");
const { encryptPii } = await import("../../piiCrypto");
const { recordConfirmedVerification, recordSubmissionSnapshot, upgradeDedupeKey } = await import("../identityVault");

const ACCOUNT = "1100090121";
const USER_ID = "tier2-user-0000-0000-0000-00000001";
const NIN = "70123456789";
const BVN = "22212345678";

const ATTEMPT_1 = new Date("2026-10-31T09:00:00Z");
const ATTEMPT_2 = new Date("2026-10-31T12:00:00Z");
const status = (message: string) => ({ status: "SUCCESS", message: "ok", data: { message, status: "Successful" } });

let server: Server;
let base = "";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY, email text, first_name text, last_name text,
      kyc_tier integer NOT NULL DEFAULT 0,
      bvn_verified boolean NOT NULL DEFAULT false, nin_verified boolean NOT NULL DEFAULT false,
      bvn_encrypted text, nin_encrypted text,
      identity_status text, kyc_rejection_reason text, identity_pending_since timestamp,
      risk_rating text, is_suspended boolean NOT NULL DEFAULT false,
      deletion_state varchar NOT NULL DEFAULT 'ACTIVE',
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now()
    );
    CREATE TABLE virtual_accounts (
      id serial PRIMARY KEY, user_id varchar NOT NULL, account_reference text NOT NULL UNIQUE,
      account_name text NOT NULL, account_number text NOT NULL, bank_name text NOT NULL,
      bank_code text, provider text NOT NULL DEFAULT 'legacy', provider_tier text,
      provider_upgrade_requested_tier text, provider_upgrade_requested_at timestamp,
      is_active boolean NOT NULL DEFAULT true, created_at timestamp DEFAULT now()
    );
    CREATE TABLE webhook_logs (
      id serial PRIMARY KEY, provider text NOT NULL, event_ref text NOT NULL, event_type text,
      status text NOT NULL DEFAULT 'processed', processed_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX webhook_logs_provider_event_ref_idx ON webhook_logs (provider, event_ref);
    CREATE TABLE webhook_queue (
      id serial PRIMARY KEY, provider text NOT NULL, payload text NOT NULL, headers text,
      status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0, last_error text,
      processed_at timestamp, created_at timestamp DEFAULT now()
    );
    CREATE TABLE security_events (
      id serial PRIMARY KEY, type text NOT NULL, severity text NOT NULL DEFAULT 'low', user_id varchar,
      ip_address text, endpoint text, details text, created_at timestamp DEFAULT now(),
      acknowledged_at timestamp, acknowledged_by varchar, acknowledged_note text
    );
    CREATE TABLE email_outbox (
      id serial PRIMARY KEY, dedupe_key text NOT NULL UNIQUE, user_id varchar, to_address text NOT NULL,
      subject text NOT NULL, html text NOT NULL, text_body text, from_address text, reply_to text,
      category varchar(48) NOT NULL, status varchar(16) NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamp NOT NULL DEFAULT now(),
      last_error text, provider_message_id text, sent_at timestamp, claimed_at timestamp,
      campaign_send_id integer, created_at timestamp NOT NULL DEFAULT now()
    );
  `);
  for (const stmt of IDENTITY_VAULT_DDL) await client.exec(stmt);

  const app = express();
  app.use(express.json());
  app.post("/api/webhooks/:provider", async (req: any, res) => {
    await handleInboundWebhook(new PsbInboundWebhook(), req, res);
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await client.close();
});

beforeEach(async () => {
  stub.statusResponse = status("Completed");
  await client.exec(`
    TRUNCATE webhook_logs, webhook_queue, security_events, email_outbox RESTART IDENTITY;
    DELETE FROM virtual_accounts; DELETE FROM users;
    DELETE FROM identity_records; DELETE FROM identity_verification_events; DELETE FROM identity_submission_snapshots;
  `);
  // The customer's SUBMISSION: Tier 1 done, Tier 2 (NIN) submitted and PENDING at 9PSB.
  await client.query(
    `INSERT INTO users (id, email, first_name, last_name, kyc_tier, bvn_verified, bvn_encrypted,
                        nin_encrypted, identity_status, identity_pending_since, risk_rating)
     VALUES ($1, 'ada@example.com', 'Ada', 'Obi', 1, true, $2, $3, 'PENDING', now(), 'MEDIUM')`,
    [USER_ID, encryptPii(BVN), encryptPii(NIN)],
  );
  await client.query(
    `INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name,
                                   provider, provider_upgrade_requested_tier, provider_upgrade_requested_at)
     VALUES ($1, $2, 'Ada Obi', $3, '9 Payment Service Bank', 'psb', '2', '2026-10-31T09:00:00Z')`,
    [USER_ID, `ref-${ACCOUNT}`, ACCOUNT],
  );
  // What the Tier 2 route records before calling wallet_upgrade: the NIN sent for this attempt.
  await recordSubmissionSnapshot({ userId: USER_ID, kind: "NIN", accountNumber: ACCOUNT, attemptAt: ATTEMPT_1, number: NIN, idType: "1" });
});

/** The customer submits again (the route re-stamps the request and snapshots what it sends). */
async function resubmit(at: Date, nin: string, opts: { accountColumn?: string | null; idType?: string } = {}) {
  await client.query(`UPDATE users SET identity_status = 'PENDING'`);
  if (opts.accountColumn !== undefined) await client.query(`UPDATE users SET nin_encrypted = $1`, [opts.accountColumn ? encryptPii(opts.accountColumn) : null]);
  await client.query(`UPDATE virtual_accounts SET provider_upgrade_requested_at = $1`, [at]);
  await recordSubmissionSnapshot({ userId: USER_ID, kind: "NIN", accountNumber: ACCOUNT, attemptAt: at, number: nin, idType: opts.idType ?? "1" });
}
const reconcileOnce = (message: string) =>
  reconcilePendingUpgrades({
    listCandidates: async () => [{ userId: USER_ID, accountNumber: ACCOUNT, requestedTier: 2, pendingSince: new Date(0) } as any],
    fetchStatus: async () => status(message) as any,
  });

async function deliver(body: unknown, opts: { auth?: boolean; pass?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.auth !== false) {
    const pass = opts.pass ?? process.env.PSB_WEBHOOK_PASSWORD!;
    headers.authorization = `Basic ${Buffer.from(`${process.env.PSB_WEBHOOK_USERNAME}:${pass}`).toString("base64")}`;
  }
  const res = await fetch(`${base}/api/webhooks/psb?event=account-upgrade`, { method: "POST", headers, body: JSON.stringify(body) });
  return res.status;
}

const settle = () => new Promise((r) => setTimeout(r, 80));
const q = async (sql: string, p: unknown[] = []) => (await client.query<any>(sql, p)).rows;
const vaultRows = () => q(`SELECT * FROM identity_records WHERE user_id = $1`, [USER_ID]);
const events = () => q(`SELECT kind, outcome, confirmation_source, dedupe_key, reason_code FROM identity_verification_events WHERE user_id = $1 ORDER BY created_at`, [USER_ID]);

describe("a submission alone never creates a verified vault record", () => {
  it("a PENDING submission has no vault record", async () => {
    expect(await vaultRows()).toHaveLength(0);
  });

  it("9PSB reports Pending: customer stays pending, nothing written", async () => {
    stub.statusResponse = status("Pending");
    expect(await deliver({ accountNumber: ACCOUNT, status: "Pending" })).toBe(200);
    await settle();
    expect((await q(`SELECT identity_status FROM users`))[0].identity_status).toBe("PENDING");
    expect(await vaultRows()).toHaveLength(0);
    expect(await events()).toHaveLength(0);
  });
});

describe("authenticated 9PSB approval creates the record", () => {
  it("creates exactly one vault record linked by customer id and verification reference", async () => {
    expect(await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tier2" })).toBe(200);
    await settle();
    const [rec] = await vaultRows();
    expect(rec).toMatchObject({
      user_id: USER_ID,
      nin_status: "VERIFIED",
      nin_last4: "6789",
      nin_provider: "9psb",
      nin_confirmation_source: "WEBHOOK",
      kyc_tier: 2,
      kyc_status: "VERIFIED",
    });
    expect(rec.nin_provider_ref).toBe(`upgrade:${ACCOUNT}:${Date.parse("2026-10-31T09:00:00Z")}`);
    expect(JSON.stringify(rec)).not.toContain(NIN);
    const ev = await events();
    expect(ev).toEqual([expect.objectContaining({ kind: "NIN", outcome: "PASSED", confirmation_source: "WEBHOOK" })]);
  });

  it("an unauthenticated post with the same body creates nothing", async () => {
    expect(await deliver({ accountNumber: ACCOUNT, status: "Completed" }, { auth: false })).toBe(401);
    expect(await deliver({ accountNumber: ACCOUNT, status: "Completed" }, { pass: "wrong" })).toBe(401);
    await settle();
    expect(await vaultRows()).toHaveLength(0);
    expect((await q(`SELECT kyc_tier FROM users`))[0].kyc_tier).toBe(1);
  });

  it("a forged 'Completed' that 9PSB's upgrade_status contradicts creates nothing", async () => {
    stub.statusResponse = status("Pending");
    expect(await deliver({ accountNumber: ACCOUNT, status: "Completed" })).toBe(200);
    await settle();
    expect(await vaultRows()).toHaveLength(0);
  });
});

describe("duplicates, retries and overlap", () => {
  it("five deliveries of the same approval: one record, one history row", async () => {
    for (let i = 0; i < 5; i++) expect(await deliver({ accountNumber: ACCOUNT, status: "Completed" })).toBe(200);
    await settle();
    expect(await vaultRows()).toHaveLength(1);
    expect((await events()).filter((e) => e.outcome === "PASSED")).toHaveLength(1);
  });

  it("concurrent deliveries do not race into two records", async () => {
    await Promise.all(Array.from({ length: 8 }, () => deliver({ accountNumber: ACCOUNT, status: "Completed" })));
    await settle();
    expect(await vaultRows()).toHaveLength(1);
    expect((await events()).filter((e) => e.outcome === "PASSED")).toHaveLength(1);
  });

  it("the reconciler finding the same approval after the webhook adds nothing", async () => {
    await deliver({ accountNumber: ACCOUNT, status: "Completed" });
    await settle();
    // Force the reconciler to look at this account again, as if the webhook had raced it.
    await reconcilePendingUpgrades({
      listCandidates: async () => [{ userId: USER_ID, accountNumber: ACCOUNT, requestedTier: 2, pendingSince: new Date(0) } as any],
      fetchStatus: async () => status("Completed") as any,
    });
    expect(await vaultRows()).toHaveLength(1);
    expect((await events()).filter((e) => e.outcome === "PASSED")).toHaveLength(1);
  });

  it("a lost webhook: the reconciler's own upgrade_status query creates the record, tagged as such", async () => {
    await reconcilePendingUpgrades({
      listCandidates: async () => [{ userId: USER_ID, accountNumber: ACCOUNT, requestedTier: 2, pendingSince: new Date(0) } as any],
      fetchStatus: async () => status("Completed") as any,
    });
    const [rec] = await vaultRows();
    expect(rec.nin_confirmation_source).toBe("PROVIDER_REQUERY");
  });
});

describe("rejection and resubmission", () => {
  it("a decline creates no verified record, records history, and the customer can resubmit", async () => {
    stub.statusResponse = status("Declined");
    expect(await deliver({ accountNumber: ACCOUNT, status: "Declined", message: "NIN name mismatch" })).toBe(200);
    await settle();
    expect(await vaultRows()).toHaveLength(0);
    expect((await q(`SELECT identity_status, kyc_rejection_reason FROM users`))[0]).toEqual({
      identity_status: "FAILED",
      kyc_rejection_reason: "NIN name mismatch",
    });
    expect(await events()).toEqual([expect.objectContaining({ kind: "NIN", outcome: "FAILED", reason_code: "DECLINED_BY_9PSB" })]);

    // Corrected resubmission (a different NIN), then 9PSB approves it.
    await resubmit(ATTEMPT_2, "70123450000", { accountColumn: "70123450000" });
    await reconcileOnce("Completed");
    const [rec] = await vaultRows();
    expect(rec).toMatchObject({ nin_status: "VERIFIED", nin_last4: "0000" });
    expect((await events()).map((e) => e.outcome)).toEqual(["FAILED", "PASSED"]);
  });

  it("records the NIN SENT for the approved attempt, not the account column", async () => {
    // Attempt 1 with NIN X is declined; the account column still holds X.
    stub.statusResponse = status("Declined");
    await deliver({ accountNumber: ACCOUNT, status: "Declined" });
    await settle();
    // Attempt 2 sends NIN Y, but the account column is left at X (as an interleaving could).
    await resubmit(ATTEMPT_2, "70199998888");
    await reconcileOnce("Completed");
    const [rec] = await vaultRows();
    expect(rec.nin_last4).toBe("8888");
    expect(rec.nin_last4).not.toBe(NIN.slice(-4));
  });

  it("a passport/licence approval raises the tier but records no NIN — same rule as the synchronous path", async () => {
    stub.statusResponse = status("Declined");
    await deliver({ accountNumber: ACCOUNT, status: "Declined" });
    await settle();
    await resubmit(ATTEMPT_2, "70199998888", { idType: "3" });
    await reconcileOnce("Completed");
    expect((await q(`SELECT kyc_tier FROM users`))[0].kyc_tier).toBe(2);
    expect(await vaultRows()).toHaveLength(0);
  });

  it("overlapping submissions with different NINs: no record, a REVIEW event for staff", async () => {
    // Attempt 2 (different NIN) submitted while attempt 1 is still pending at 9PSB.
    await resubmit(ATTEMPT_2, "70155554444", { accountColumn: "70155554444" });
    expect(await deliver({ accountNumber: ACCOUNT, status: "Completed" })).toBe(200);
    await settle();
    expect(await vaultRows()).toHaveLength(0);
    expect(await events()).toEqual([expect.objectContaining({ kind: "NIN", outcome: "REVIEW", reason_code: "AMBIGUOUS_ATTEMPT" })]);
  });

  it("a resubmission of the SAME NIN while pending is not ambiguous", async () => {
    await resubmit(ATTEMPT_2, NIN);
    await reconcileOnce("Completed");
    expect((await vaultRows())[0]).toMatchObject({ nin_status: "VERIFIED", nin_last4: "6789" });
  });

  it("an approval with no submission snapshot (pre-vault attempt) writes no record, only a REVIEW event", async () => {
    await client.query(`DELETE FROM identity_submission_snapshots`);
    await deliver({ accountNumber: ACCOUNT, status: "Completed" });
    await settle();
    expect(await vaultRows()).toHaveLength(0);
    expect(await events()).toEqual([expect.objectContaining({ outcome: "REVIEW", reason_code: "NO_SUBMISSION_SNAPSHOT" })]);
  });

  it("a synchronous wallet_upgrade SUCCESS followed by 9PSB's webhook for the same attempt records once", async () => {
    await client.query(`UPDATE users SET nin_verified = true, kyc_tier = 2, identity_status = 'VERIFIED'`);
    expect(
      (
        await recordConfirmedVerification({
          userId: USER_ID, kind: "NIN", source: "PROVIDER_RESPONSE", providerRef: `upgrade:${ACCOUNT}:${ATTEMPT_1.getTime()}`,
          dedupeKey: upgradeDedupeKey("PASSED", ACCOUNT, ATTEMPT_1), submittedNumber: NIN,
        })
      ).status,
    ).toBe("CREATED");
    await deliver({ accountNumber: ACCOUNT, status: "Completed" });
    await settle();
    expect((await events()).filter((e) => e.outcome === "PASSED")).toHaveLength(1);
    expect((await vaultRows())[0].nin_confirmation_source).toBe("PROVIDER_RESPONSE");
  });

  it("two declines on two separate attempts are both kept in history", async () => {
    stub.statusResponse = status("Declined");
    await deliver({ accountNumber: ACCOUNT, status: "Declined" });
    await settle();
    await resubmit(ATTEMPT_2, NIN);
    await reconcileOnce("Declined");
    expect((await events()).filter((e) => e.outcome === "FAILED")).toHaveLength(2);
    expect(await vaultRows()).toHaveLength(0);
  });
});

describe("Tier 1: 9PSB's synchronous SUCCESS is the confirmation (no webhook exists for BVN)", () => {
  beforeEach(async () => {
    await client.query(`UPDATE users SET identity_status = 'VERIFIED', nin_encrypted = NULL`);
  });

  it("creates the BVN record with the returned profile encrypted and the number never stored", async () => {
    const r = await recordConfirmedVerification({
      userId: USER_ID,
      kind: "BVN",
      source: "PROVIDER_RESPONSE",
      providerRef: "PP-ID-1",
      dedupeKey: "BVN:PASSED:PP-ID-1",
      providerIdentityNumber: BVN,
      profile: { firstName: "Ada", lastName: "Obi", dateOfBirth: "1990-05-05", gender: "Female", phoneNumber: "08012345678" },
    });
    expect(r.status).toBe("CREATED");
    const [rec] = await vaultRows();
    expect(rec).toMatchObject({ bvn_status: "VERIFIED", bvn_last4: "5678", bvn_confirmation_source: "PROVIDER_RESPONSE" });
    expect(rec.verified_profile_encrypted).toMatch(/^[0-9a-f]{24}:[0-9a-f]{32}:/);
    expect(JSON.stringify(rec)).not.toContain(BVN);
    expect(JSON.stringify(rec)).not.toContain("Obi");
  });

  it("a retried request with the same 9PSB reference is a no-op", async () => {
    const input = { userId: USER_ID, kind: "BVN" as const, source: "PROVIDER_RESPONSE" as const, providerRef: "PP-ID-1", dedupeKey: "BVN:PASSED:PP-ID-1" };
    expect((await recordConfirmedVerification(input)).status).toBe("CREATED");
    expect((await recordConfirmedVerification(input)).status).toBe("DUPLICATE");
    expect(await vaultRows()).toHaveLength(1);
  });

  it("refuses when 9PSB's returned number differs from the submitted one", async () => {
    const r = await recordConfirmedVerification({
      userId: USER_ID, kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: "PP-ID-2",
      dedupeKey: "BVN:PASSED:PP-ID-2", providerIdentityNumber: "22299999999",
    });
    expect(r).toEqual({ status: "REFUSED", reason: "IDENTITY_NUMBER_MISMATCH" });
    expect(await vaultRows()).toHaveLength(0);
  });

  it("refuses when the account's own KYC does not say verified (a stray call cannot mint a record)", async () => {
    await client.query(`UPDATE users SET bvn_verified = false`);
    const r = await recordConfirmedVerification({ userId: USER_ID, kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: "x", dedupeKey: "k" });
    expect(r).toEqual({ status: "REFUSED", reason: "NOT_VERIFIED_ON_ACCOUNT" });
  });

  it("refuses a sandbox test-mode (SIMULATED) grant", async () => {
    await client.query(`UPDATE users SET identity_status = 'SIMULATED'`);
    const r = await recordConfirmedVerification({ userId: USER_ID, kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: "x", dedupeKey: "k2" });
    expect(r).toEqual({ status: "REFUSED", reason: "SIMULATED" });
    expect(await vaultRows()).toHaveLength(0);
  });

  it("refuses a NIN approval when no submitted NIN is given (the account column is never trusted)", async () => {
    await client.query(`UPDATE users SET nin_verified = true, nin_encrypted = $1`, [encryptPii(NIN)]);
    const r = await recordConfirmedVerification({ userId: USER_ID, kind: "NIN", source: "WEBHOOK", providerRef: "x", dedupeKey: "k3" });
    expect(r).toEqual({ status: "REFUSED", reason: "NO_NUMBER_ON_FILE" });
  });

  it("IDENTITY_VAULT_PROFILE_FIELDS narrows what is retained", async () => {
    process.env.IDENTITY_VAULT_PROFILE_FIELDS = "firstName,lastName";
    try {
      await recordConfirmedVerification({
        userId: USER_ID, kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: "PP-ID-3", dedupeKey: "BVN:PASSED:PP-ID-3",
        profile: { firstName: "Ada", lastName: "Obi", address: "1 Marina, Lagos", phoneNumber: "08012345678" },
      });
      const { decryptVerifiedProfile } = await import("../identityVault");
      const [rec] = await vaultRows();
      expect(decryptVerifiedProfile(rec.verified_profile_encrypted)).toEqual({ firstName: "Ada", lastName: "Obi" });
    } finally {
      delete process.env.IDENTITY_VAULT_PROFILE_FIELDS;
    }
  });
});
