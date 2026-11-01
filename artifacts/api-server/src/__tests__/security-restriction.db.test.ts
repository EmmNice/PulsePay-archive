import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import bcrypt from "bcryptjs";

/*
 * Duress PIN / Emergency Lock / recovery (src/security/) against a real Postgres engine (PGlite).
 *
 * Covers the binding parts: the in-transaction refusal at the debit chokepoint, that inbound money
 * still lands, activation and its protections, the duress PIN inside PIN verification and the debit
 * PIN gate (including the biometric bypass), and every recovery rule. The gate's route coverage is in
 * security-gate.test.ts. PGlite is one connection, so true parallel races are exercised live on dev.
 */

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: { query: (q: string, p?: unknown[]) => client.query(q, p as any[]) },
}));

const freezeAllCardsForUser = vi.fn(async (_o: any) => [{ ok: true }]);
const transition = vi.fn(async (_o: any) => ({ ok: true }));
vi.mock("../cards/lifecycle.js", () => ({ freezeAllCardsForUser, transition }));
vi.mock("../cards/lifecycle", () => ({ freezeAllCardsForUser, transition }));

const revokeSessionsForSecurityAction = vi.fn(async () => {});
vi.mock("../transferHold", async (orig) => ({ ...(await orig<any>()), revokeSessionsForSecurityAction }));
const revokeAllFamiliesForUser = vi.fn(async () => {});
vi.mock("../refreshTokenStore", async (orig) => ({ ...(await orig<any>()), revokeAllFamiliesForUser }));
const revokeBiometricToken = vi.fn(async () => {});
vi.mock("../biometricAuth", async (orig) => ({ ...(await orig<any>()), revokeBiometricToken }));
const revokeTxnBiometricToken = vi.fn(async () => {});
vi.mock("../biometricPin", async (orig) => ({ ...(await orig<any>()), revokeTxnBiometricToken }));
const revokeWebauthnCredential = vi.fn(async () => {});
vi.mock("../webauthn", async (orig) => ({ ...(await orig<any>()), revokeWebauthnCredential }));
const revokeSigningSecret = vi.fn(async () => {});
vi.mock("../requestSigning", async (orig) => ({ ...(await orig<any>()), revokeSigningSecret }));
const logSecurityEvent = vi.fn(async () => {});
vi.mock("../securityTelemetry", async (orig) => ({ ...(await orig<any>()), logSecurityEvent }));

const { storage } = await import("../storage");
const { securityRestrictionCommands } = await import("../migrate_security_restriction");
const restriction = await import("../security/restriction");
const recovery = await import("../security/recovery");
const { verifyTransferPin, matchesDuressPin } = await import("../pin");
const { checkPinForDebit } = await import("../pinGate");
const { DURESS_COVER, EMERGENCY_LOCK_REFUSAL } = await import("../security/policy");
const { LimitExceededError } = await import("../limits");
const { toSafeUser } = await import("../safeUser");

const USER = "cust-1";
const PIN = "4826";
const DURESS = "7193";
const PASSWORD = "Correct-Horse-9";
let walletId = 0;

const STAFF_A = { id: "staff-a", name: "Ada", staffId: "PP1001", email: "ada@pulsepay.test" };
const STAFF_B = { id: "staff-b", name: "Bola", staffId: "PP1002", email: "bola@pulsepay.test" };
const SUPER = { id: "staff-s", name: "Sade", staffId: "PP1003", email: "sade@pulsepay.test" };

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email text, first_name text, last_name text,
      is_test_actor boolean NOT NULL DEFAULT false,
      password_hash text, transfer_pin_hash text,
      forces_pin_reset boolean NOT NULL DEFAULT false,
      pin_attempts integer NOT NULL DEFAULT 0,
      pin_last_failed_at timestamp, account_locked_until timestamp,
      is_manually_locked boolean NOT NULL DEFAULT false,
      bound_device_id text, account_state text DEFAULT 'ACTIVE',
      reactivation_otp text, reactivation_otp_expires_at timestamp,
      known_device_hashes text DEFAULT '["d1"]', last_device_hash text DEFAULT 'd1'
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT 0, currency text NOT NULL DEFAULT 'NGN',
      CONSTRAINT wallets_balance_is_a_sane_amount CHECK (balance <> 'NaN'::numeric AND balance >= 0)
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      gateway_transaction_reference text, from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL, available_balance_before numeric(12,2), available_balance_after numeric(12,2),
      type text NOT NULL, direction text, status text NOT NULL DEFAULT 'completed', note text,
      created_at timestamp DEFAULT now(), assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp, requery_attempts integer NOT NULL DEFAULT 0,
      provider_status text, reconciliation_note text, meter_token text, meter_token_at timestamp
    );
    CREATE TABLE card_obligations (
      id serial PRIMARY KEY, user_id varchar NOT NULL, source text NOT NULL, source_ref text NOT NULL,
      outstanding_ngn numeric(14,2) NOT NULL DEFAULT 0, status text NOT NULL DEFAULT 'OUTSTANDING'
    );
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY, user_id text, card_id text, status text, freeze_reason text
    );
  `);
  for (const q of securityRestrictionCommands()) await client.exec(q);
});

beforeEach(async () => {
  vi.clearAllMocks();
  await client.exec(`
    DROP TRIGGER IF EXISTS security_incident_events_no_change ON security_incident_events;
    DELETE FROM security_incident_events; DELETE FROM security_recovery_requests; DELETE FROM security_incidents;
    CREATE TRIGGER security_incident_events_no_change BEFORE UPDATE OR DELETE ON security_incident_events
      FOR EACH ROW EXECUTE FUNCTION security_incident_events_append_only();
    DELETE FROM transactions; DELETE FROM wallets; DELETE FROM users; DELETE FROM virtual_cards;
  `);
  const [pinHash, duressHash, pwHash] = await Promise.all([
    bcrypt.hash(PIN, 4), bcrypt.hash(DURESS, 4), bcrypt.hash(PASSWORD, 4),
  ]);
  await client.query(
    `INSERT INTO users (id, email, first_name, password_hash, transfer_pin_hash, duress_pin_hash, bound_device_id)
     VALUES ($1, 'cust@pulsepay.test', 'Chi', $2, $3, $4, 'dev-1')`,
    [USER, pwHash, pinHash, duressHash],
  );
  const w = await client.query<{ id: number }>(`INSERT INTO wallets (user_id, balance) VALUES ($1, 10000) RETURNING id`, [USER]);
  walletId = w.rows[0].id;
  await client.query(`INSERT INTO virtual_cards (user_id, card_id, status, freeze_reason) VALUES ($1, 'card-1', 'active', NULL)`, [USER]);
});

const one = async <T = any>(q: string, p: unknown[] = []): Promise<T> => (await client.query<T>(q, p as any[])).rows[0];
const balance = async () => Number((await one<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId])).balance);
const restrictionOf = async () => (await one<{ security_restriction: string | null }>(`SELECT security_restriction FROM users WHERE id = $1`, [USER])).security_restriction;
const events = async () => (await client.query<{ event: string }>(`SELECT event FROM security_incident_events WHERE user_id = $1 ORDER BY id`, [USER])).rows.map((r) => r.event);
const actor = { type: "CUSTOMER" as const, id: USER };

describe("the debit chokepoint refuses while restricted, and inbound money still lands", () => {
  it("an ordinary debit goes through when there is no restriction (regression)", async () => {
    await storage.debitWallet(walletId, 500, "airtime", "airtime");
    expect(await balance()).toBe(9500);
  });

  it("DURESS: the debit is refused with the silent cover and the balance is untouched", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    const err = await storage.debitWallet(walletId, 500, "airtime", "airtime").catch((e) => e);
    expect(err).toBeInstanceOf(LimitExceededError);
    expect(err.rejection.code).toBe(DURESS_COVER.body.code);
    expect(err.rejection.message).toBe(DURESS_COVER.body.message);
    expect(await balance()).toBe(10000);
  });

  it("EMERGENCY_LOCK: the debit is refused with the explicit lock refusal", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    const err = await storage.debitWallet(walletId, 500, "transfer", "transfer").catch((e) => e);
    expect(err.rejection.code).toBe(EMERGENCY_LOCK_REFUSAL.body.code);
    expect(await balance()).toBe(10000);
  });

  it("the limit-checked path refuses too (evaluateSpend checks the restriction before any limit)", async () => {
    const { evaluateSpend } = await import("../limits");
    const base = { tier: 3 as any, amount: 100, spent: 0 };
    expect(evaluateSpend({ ...base, securityRestriction: "DURESS" })).toMatchObject({ code: "SERVICE_DISABLED", message: DURESS_COVER.body.message });
    expect(evaluateSpend({ ...base, securityRestriction: "EMERGENCY_LOCK" })).toMatchObject({ code: "EMERGENCY_LOCK_ACTIVE" });
    expect(String(evaluateSpend({ ...base, securityRestriction: null })?.code ?? "")).not.toMatch(/SERVICE_DISABLED|EMERGENCY_LOCK_ACTIVE/);
  });

  it("PulsePay's own correction (systemDebit) is not refused", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    await storage.debitWallet(walletId, 100, "Admin adjustment", "debit", { systemDebit: true });
    expect(await balance()).toBe(9900);
  });

  it("incoming money is credited while DURESS or EMERGENCY_LOCK is active", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    await storage.creditWallet(walletId, 2500, "Inbound transfer", "credit");
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    await storage.creditWallet(walletId, 1000, "Inbound transfer", "credit");
    expect(await balance()).toBe(13500);
  });
});

describe("activation", () => {
  it("is idempotent per kind and leaves a full trail", async () => {
    const a = await restriction.activateSecurityRestriction(USER, "DURESS", { via: "pin:money", actor, ip: "1.2.3.4" });
    const b = await restriction.activateSecurityRestriction(USER, "DURESS", { via: "pin:money", actor });
    expect(a.alreadyActive).toBe(false);
    expect(b.alreadyActive).toBe(true);
    expect(b.incidentId).toBe(a.incidentId);
    expect((await one(`SELECT count(*)::int AS n FROM security_incidents`)).n).toBe(1);
    expect(await events()).toEqual(["ACTIVATED", "PROTECTIONS_APPLIED", "ACTIVATION_REPEATED"]);
    expect(freezeAllCardsForUser).toHaveBeenCalledTimes(1);
  });

  it("DURESS freezes cards silently and does NOT end sessions", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    expect(freezeAllCardsForUser).toHaveBeenCalledWith(expect.objectContaining({ userId: USER, reason: "SECURITY_DURESS" }));
    expect(revokeSessionsForSecurityAction).not.toHaveBeenCalled();
    const u = await one(`SELECT account_state, bound_device_id FROM users WHERE id = $1`, [USER]);
    expect(u).toEqual({ account_state: "ACTIVE", bound_device_id: "dev-1" });
  });

  it("EMERGENCY_LOCK ends every session and way in, and forces the new-device check", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    expect(freezeAllCardsForUser).toHaveBeenCalledWith(expect.objectContaining({ reason: "SECURITY_LOCK" }));
    for (const fn of [revokeSessionsForSecurityAction, revokeAllFamiliesForUser, revokeBiometricToken, revokeTxnBiometricToken, revokeWebauthnCredential, revokeSigningSecret]) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
    const u = await one(`SELECT account_state, bound_device_id, known_device_hashes, last_device_hash FROM users WHERE id = $1`, [USER]);
    expect(u).toEqual({ account_state: "PENDING_REACTIVATION", bound_device_id: null, known_device_hashes: "[]", last_device_hash: "d1" });
    expect((await one(`SELECT sessions_revoked FROM security_incidents`)).sessions_revoked).toBe(true);
  });

  it("a lock after duress makes the account explicitly locked and re-tags the duress card freeze", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    await client.exec(`UPDATE virtual_cards SET status = 'frozen', freeze_reason = 'SECURITY_DURESS'`);
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
    expect((await one(`SELECT freeze_reason FROM virtual_cards`)).freeze_reason).toBe("SECURITY_LOCK");
  });

  it("a later DURESS never downgrades an explicit lock", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
  });

  it("the incident trail is append-only", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    await expect(client.exec(`UPDATE security_incident_events SET event = 'X'`)).rejects.toThrow(/append-only/);
    await expect(client.exec(`DELETE FROM security_incident_events`)).rejects.toThrow(/append-only/);
  });
});

describe("the duress PIN in PIN verification", () => {
  it("the normal PIN verifies as normal and activates nothing (regression)", async () => {
    const r = await verifyTransferPin(USER, PIN);
    expect(r).toEqual({ valid: true, locked: false });
    expect(await restrictionOf()).toBeNull();
  });

  it("the duress PIN looks valid, and the restriction is already committed when it returns", async () => {
    const r = await verifyTransferPin(USER, DURESS, { via: "POST /api/transfers/internal", ip: "9.9.9.9" });
    expect(r.valid).toBe(true);
    expect(r.duress).toBe(true);
    expect(await restrictionOf()).toBe("DURESS");
    const inc = await one(`SELECT kind, activated_via, activated_ip FROM security_incidents`);
    expect(inc).toEqual({ kind: "DURESS", activated_via: "POST /api/transfers/internal", activated_ip: "9.9.9.9" });
  });

  it("a wrong PIN still counts as wrong, and a duress entry resets the attempt counter like a correct one", async () => {
    const wrong = await verifyTransferPin(USER, "0000");
    expect(wrong.valid).toBe(false);
    expect(wrong.attemptsLeft).toBe(3);
    await verifyTransferPin(USER, DURESS);
    expect((await one(`SELECT pin_attempts FROM users WHERE id = $1`, [USER])).pin_attempts).toBe(0);
  });

  it("matchesDuressPin tells PIN setup when a new PIN would collide", async () => {
    expect(await matchesDuressPin(USER, DURESS)).toBe(true);
    expect(await matchesDuressPin(USER, PIN)).toBe(false);
  });
});

describe("the debit PIN gate", () => {
  it("normal PIN passes when unrestricted (regression)", async () => {
    expect(await checkPinForDebit(USER, PIN)).toEqual({ ok: true });
  });

  it("the duress PIN returns exactly the disabled-service reply and activates DURESS", async () => {
    const out = await checkPinForDebit(USER, DURESS);
    expect(out).toEqual({ ok: false, status: 503, body: DURESS_COVER.body });
    expect(await restrictionOf()).toBe("DURESS");
  });

  it("once restricted, the right PIN, biometric approval and passkey approval are all refused", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    expect(await checkPinForDebit(USER, PIN)).toMatchObject({ ok: false, status: 503 });
    expect(await checkPinForDebit(USER, undefined, { biometricAuthorized: true })).toMatchObject({ ok: false, status: 503 });
    expect(await checkPinForDebit(USER, undefined, { webauthnAuthorized: true })).toMatchObject({ ok: false, status: 503 });
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    expect(await checkPinForDebit(USER, PIN, { biometricAuthorized: true })).toEqual({ ok: false, ...EMERGENCY_LOCK_REFUSAL, body: { ...EMERGENCY_LOCK_REFUSAL.body } });
  });
});

describe("the customer object never carries the restriction or the duress PIN", () => {
  it("toSafeUser strips them", () => {
    const safe = toSafeUser({ id: USER, securityRestriction: "DURESS", securityRestrictedAt: new Date(), duressPinHash: "x", duressPinSetAt: new Date() } as any) as any;
    expect(safe.securityRestriction).toBeUndefined();
    expect(safe.securityRestrictedAt).toBeUndefined();
    expect(safe.duressPinHash).toBeUndefined();
    expect(safe.duressPinSetAt).toBeUndefined();
  });
});

async function proveAll(reqId: string, face = true) {
  await recovery.recordProof(USER, reqId, "EMAIL", { ip: null });
  await recovery.recordProof(USER, reqId, "PASSWORD", { ip: null });
  if (face) await recovery.recordProof(USER, reqId, "FACE", { ip: null, faceMethod: "9psb:IDENTITY_AUTHORITY" });
}

describe("self-service recovery", () => {
  it("an account under duress alone looks unlocked to the customer (NOT_LOCKED)", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    await expect(recovery.startCustomerRecovery(USER, null)).rejects.toMatchObject({ code: "NOT_LOCKED" });
  });

  it("is refused while a duress incident is active, even under an explicit lock", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    await expect(recovery.startCustomerRecovery(USER, null)).rejects.toMatchObject({ code: "SUPPORT_RECOVERY_REQUIRED" });
    expect(await events()).toContain("SELF_SERVICE_REFUSED");
  });

  it("needs every proof; then lifts the lock, forces a new PIN and unfreezes only security-frozen cards", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    await client.exec(`UPDATE virtual_cards SET status = 'frozen', freeze_reason = 'SECURITY_LOCK'`);
    await client.query(`INSERT INTO virtual_cards (user_id, card_id, status, freeze_reason) VALUES ($1, 'card-fraud', 'frozen', 'FRAUD_SUSPECTED')`, [USER]);
    const r = await recovery.startCustomerRecovery(USER, null);
    expect(r.method).toBe("SELF_SERVICE");
    await recovery.recordProof(USER, r.id, "EMAIL", { ip: null });
    await recovery.recordProof(USER, r.id, "PASSWORD", { ip: null });
    await expect(recovery.completeSelfService(USER, r.id, null)).rejects.toMatchObject({ code: "RECOVERY_INCOMPLETE" });
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");

    await recovery.recordProof(USER, r.id, "FACE", { ip: null, faceMethod: "9psb:IDENTITY_AUTHORITY" });
    await recovery.completeSelfService(USER, r.id, null);
    expect(await restrictionOf()).toBeNull();
    expect((await one(`SELECT forces_pin_reset FROM users WHERE id = $1`, [USER])).forces_pin_reset).toBe(true);
    expect((await one(`SELECT status FROM security_incidents`)).status).toBe("RECOVERED");
    expect(transition).toHaveBeenCalledTimes(1);
    expect(transition).toHaveBeenCalledWith(expect.objectContaining({ cardId: "card-1", action: "UNFREEZE" }));
    // A completed request cannot be replayed.
    await expect(recovery.completeSelfService(USER, r.id, null)).rejects.toMatchObject({ code: "RECOVERY_NOT_OPEN" });
    // Money moves again once a new PIN is set (the PIN gate asks for it first).
    expect(await checkPinForDebit(USER, PIN)).toMatchObject({ ok: false, body: { code: "PIN_SETUP_REQUIRED" } });
  });

  it("five wrong passwords close the request", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    const r = await recovery.startCustomerRecovery(USER, null);
    let closed = false;
    for (let i = 0; i < 5; i += 1) closed = (await recovery.recordProofFailure(USER, r.id, "PASSWORD", { ip: null })).closed;
    expect(closed).toBe(true);
    await expect(recovery.recordProof(USER, r.id, "EMAIL", { ip: null })).rejects.toMatchObject({ code: "RECOVERY_NOT_OPEN" });
  });

  it("an expired request cannot be used", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    const r = await recovery.startCustomerRecovery(USER, null);
    await proveAll(r.id);
    await client.query(`UPDATE security_recovery_requests SET expires_at = now() - interval '1 minute' WHERE id = $1`, [r.id]);
    await expect(recovery.completeSelfService(USER, r.id, null)).rejects.toMatchObject({ code: "RECOVERY_EXPIRED" });
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
  });

  it("another customer cannot complete someone else's request", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    const r = await recovery.startCustomerRecovery(USER, null);
    await proveAll(r.id);
    await expect(recovery.completeSelfService("someone-else", r.id, null)).rejects.toMatchObject({ code: "RECOVERY_NOT_FOUND" });
    await expect(recovery.recordProof("someone-else", r.id, "EMAIL", { ip: null })).rejects.toMatchObject({ code: "RECOVERY_NOT_OPEN" });
  });
});

describe("support-assisted recovery", () => {
  it("lifts duress only after customer proofs, a first approval and a DIFFERENT second approval", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor });
    const r = await recovery.openAssistedRecovery(USER, STAFF_A, "Customer called from a safe number", null);
    expect(r.method).toBe("SUPPORT_ASSISTED");

    // No approval before identity is proven.
    await expect(recovery.reviewAssistedRecovery(r.id, STAFF_A, "approve", "looks fine", null)).rejects.toMatchObject({ code: "IDENTITY_NOT_VERIFIED" });
    await proveAll(r.id);
    await recovery.reviewAssistedRecovery(r.id, STAFF_A, "approve", "identity confirmed", null);
    expect(await restrictionOf()).toBe("DURESS");

    // The same person cannot give both approvals.
    await expect(recovery.secondApproveAssistedRecovery(r.id, STAFF_A, null)).rejects.toMatchObject({ code: "SECOND_APPROVER_MUST_DIFFER" });
    expect(await restrictionOf()).toBe("DURESS");

    await recovery.secondApproveAssistedRecovery(r.id, STAFF_B, null);
    expect(await restrictionOf()).toBeNull();
    const ev = await events();
    for (const e of ["RECOVERY_OPENED_BY_STAFF", "RECOVERY_FIRST_APPROVAL", "RECOVERY_SECOND_APPROVAL", "RESTRICTION_LIFTED"]) expect(ev).toContain(e);
    await expect(recovery.secondApproveAssistedRecovery(r.id, SUPER, null)).rejects.toMatchObject({ code: "RECOVERY_NOT_AWAITING_APPROVAL" });
  });

  it("the face override needs a named procedure and written evidence, and the overrider cannot approve", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    const r = await recovery.openAssistedRecovery(USER, STAFF_A, "Customer visited the office with ID", null);
    await proveAll(r.id, false);
    await expect(recovery.overrideFaceCheck(r.id, SUPER, "JUST_TRUST_ME", "x".repeat(50), null)).rejects.toMatchObject({ code: "INVALID_PROCEDURE" });
    await expect(recovery.overrideFaceCheck(r.id, SUPER, "IN_PERSON_ID_CHECK", "seen", null)).rejects.toMatchObject({ code: "EVIDENCE_REQUIRED" });
    await recovery.overrideFaceCheck(r.id, SUPER, "IN_PERSON_ID_CHECK", "NIN slip and passport checked in person at Lekki office by Sade", null);
    await expect(recovery.reviewAssistedRecovery(r.id, SUPER, "approve", "approving myself", null)).rejects.toMatchObject({ code: "OVERRIDER_CANNOT_APPROVE" });
    await recovery.reviewAssistedRecovery(r.id, STAFF_A, "approve", "documents match", null);
    await expect(recovery.secondApproveAssistedRecovery(r.id, SUPER, null)).rejects.toMatchObject({ code: "OVERRIDER_CANNOT_APPROVE" });
    await recovery.secondApproveAssistedRecovery(r.id, STAFF_B, null);
    expect(await restrictionOf()).toBeNull();
    expect(await events()).toContain("FACE_CHECK_OVERRIDDEN");
  });

  it("the email and password proofs cannot be skipped, even with an override", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    const r = await recovery.openAssistedRecovery(USER, STAFF_A, "Customer called in from the registered phone", null);
    await recovery.overrideFaceCheck(r.id, SUPER, "VIDEO_CALL_ID_CHECK", "Video call 14:05, NIN card matched face and details", null);
    await expect(recovery.reviewAssistedRecovery(r.id, STAFF_A, "approve", "approve anyway", null)).rejects.toMatchObject({ code: "IDENTITY_NOT_VERIFIED" });
  });

  it("staff cannot recover their own customer account", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    const self = { ...STAFF_A, email: "cust@pulsepay.test" };
    await expect(recovery.openAssistedRecovery(USER, self, "it is my own account", null)).rejects.toMatchObject({ code: "SELF_RECOVERY_REFUSED" });
  });

  it("cannot be opened for an unrestricted account, and a rejection leaves the restriction in place", async () => {
    await expect(recovery.openAssistedRecovery(USER, STAFF_A, "nothing to recover here", null)).rejects.toMatchObject({ code: "NOT_RESTRICTED" });
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor });
    const r = await recovery.openAssistedRecovery(USER, STAFF_A, "Caller could not answer checks", null);
    await recovery.reviewAssistedRecovery(r.id, STAFF_B, "reject", "caller failed security questions", null);
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
    await expect(recovery.secondApproveAssistedRecovery(r.id, STAFF_A, null)).rejects.toMatchObject({ code: "RECOVERY_NOT_AWAITING_APPROVAL" });
  });
});
