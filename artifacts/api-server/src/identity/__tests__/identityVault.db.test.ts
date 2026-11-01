import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createIdentityTestDb, dumpIdentityTables, truncateIdentity } from "./pgliteHarness";

const { client, db: testDb } = await createIdentityTestDb();

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const securityEvents: Array<{ type: string; opts: any }> = [];
vi.mock("../../securityTelemetry", () => ({
  logSecurityEvent: async (type: string, opts: any) => {
    securityEvents.push({ type, opts });
  },
  getClientIp: () => "203.0.113.5",
}));

const { encryptPii } = await import("../../piiCrypto");
const vault = await import("../identityVault");

const BVN_A = "22212345678";
const BVN_B = "22298765432";

async function verifiedUser(id: string, bvn: string) {
  await client.query(
    `INSERT INTO users (id, email, first_name, last_name, kyc_tier, identity_status, bvn_verified, bvn_encrypted)
     VALUES ($1, $2, 'Ada', 'Obi', 1, 'VERIFIED', true, $3)`,
    [id, `${id}@example.com`, encryptPii(bvn)],
  );
}

let seq = 0;
/** 9PSB confirmed this customer's BVN (as the Tier 1 route records it). */
async function confirm(id: string, ref = `PSB-${id}-${++seq}`) {
  return vault.recordConfirmedVerification({
    userId: id, kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: ref, dedupeKey: `BVN:PASSED:${ref}`,
  });
}

beforeAll(() => {
  delete process.env.IDENTITY_INDEX_KEY;
});

beforeEach(async () => {
  await truncateIdentity(client);
  securityEvents.length = 0;
});

afterAll(async () => {
  await client.close();
});

describe("vault records are written only from a 9PSB confirmation", () => {
  it("creates a record with status, last four digits, blind index and the 9PSB reference", async () => {
    await verifiedUser("u1", BVN_A);
    expect((await confirm("u1", "PSB-REF-1")).status).toBe("CREATED");
    const { rows } = await client.query<any>(`SELECT * FROM identity_records WHERE user_id = 'u1'`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kyc_status: "VERIFIED", bvn_status: "VERIFIED", bvn_last4: "5678", bvn_provider_ref: "PSB-REF-1",
      bvn_confirmation_source: "PROVIDER_RESPONSE", product_scope: "pulsepay",
    });
    expect(rows[0].bvn_index).toMatch(/^[0-9a-f]{64}$/);
    const events = await client.query<any>(`SELECT * FROM identity_verification_events WHERE user_id = 'u1'`);
    expect(events.rows[0]).toMatchObject({ kind: "BVN", outcome: "PASSED", provider: "9psb", environment: "SANDBOX" });
  });

  it("reading status never creates a record — a verified account without a confirmation has none", async () => {
    await verifiedUser("u1", BVN_A);
    const status = await vault.getCustomerIdentityStatus("u1");
    expect(status.vaultVerified).toBe(false);
    expect(status.submission.status).toBe("VERIFIED");
    await vault.getIdentityRecordDetail("u1");
    const { rows } = await client.query<any>(`SELECT count(*)::int AS n FROM identity_records`);
    expect(rows[0].n).toBe(0);
  });

  it("reports a pending and a rejected submission without a vault record", async () => {
    await client.query(`INSERT INTO users (id, identity_status) VALUES ('p', 'PENDING'), ('r', 'FAILED')`);
    await client.query(`UPDATE users SET kyc_rejection_reason = 'Name mismatch' WHERE id = 'r'`);
    expect((await vault.getCustomerIdentityStatus("p")).submission).toEqual({ status: "PENDING", rejectionReason: null });
    // Customers get plain copy; the stored provider text is for staff only.
    expect((await vault.getCustomerIdentityStatus("r")).submission).toEqual({ status: "REJECTED", rejectionReason: vault.CUSTOMER_REJECTION_MESSAGE });
    expect((await vault.getCustomerIdentityStatus("r")).vaultVerified).toBe(false);
  });

  it("never stores the full BVN anywhere in the identity tables", async () => {
    await verifiedUser("u1", BVN_A);
    await confirm("u1");
    await vault.recordIdentityAccess({ id: "staff-1", email: "s@pulsepay.test", ip: null }, { action: "VIEW_RECORD", targetUserId: "u1", reason: "testing exposure" });
    const dump = await dumpIdentityTables(client);
    expect(dump).not.toContain(BVN_A);
    expect(dump).toContain("5678");
  });

  it("a rejected outcome is history only", async () => {
    await verifiedUser("u1", BVN_A);
    expect(await vault.recordUnconfirmedOutcome({ userId: "u1", kind: "BVN", outcome: "FAILED", reasonCode: "NOT_VERIFIED", dedupeKey: "BVN:FAILED:x" })).toBe(true);
    expect(await vault.recordUnconfirmedOutcome({ userId: "u1", kind: "BVN", outcome: "FAILED", reasonCode: "NOT_VERIFIED", dedupeKey: "BVN:FAILED:x" })).toBe(false);
    const { rows } = await client.query<any>(`SELECT count(*)::int AS n FROM identity_records`);
    expect(rows[0].n).toBe(0);
  });

  it("keeps the first verification time across later confirmations", async () => {
    await verifiedUser("u1", BVN_A);
    await confirm("u1");
    const first = await client.query<any>(`SELECT bvn_verified_at FROM identity_records`);
    await new Promise((r) => setTimeout(r, 5));
    expect((await confirm("u1")).status).toBe("UPDATED");
    const second = await client.query<any>(`SELECT count(*)::int AS n, max(bvn_verified_at) AS at FROM identity_records`);
    expect(second.rows[0].n).toBe(1);
    expect(new Date(second.rows[0].at).getTime()).toBe(new Date(first.rows[0].bvn_verified_at).getTime());
  });

  it("refuses an unknown user, and the safe wrapper never throws", async () => {
    expect(await confirm("ghost")).toEqual({ status: "REFUSED", reason: "UNKNOWN_USER" });
    await expect(
      vault.recordConfirmedVerificationSafely({ userId: "ghost", kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: "x", dedupeKey: "y" }),
    ).resolves.toBeTruthy();
  });

  it("the product scope CHECK constraint refuses another ENICE product's rows", async () => {
    await expect(
      client.query(`INSERT INTO identity_records (user_id, product_scope) VALUES ('x', 'other-product')`),
    ).rejects.toThrow();
  });
});

describe("duplicate identity detection", () => {
  it("flags the second account holding the same BVN and raises a security event", async () => {
    await verifiedUser("first", BVN_A);
    await confirm("first");
    await verifiedUser("second", BVN_A);
    await confirm("second");

    const { rows } = await client.query<any>(`SELECT user_id, duplicate_of_user_id FROM identity_records ORDER BY user_id`);
    const second = rows.find((r) => r.user_id === "second");
    const first = rows.find((r) => r.user_id === "first");
    // Both holders are flagged, since either could be the impostor.
    expect(second.duplicate_of_user_id).toBe("first");
    expect(first.duplicate_of_user_id).toBe("second");
    expect(securityEvents.map((e) => e.type)).toContain("identity_duplicate_detected");
    const ev = await client.query<any>(`SELECT * FROM identity_verification_events WHERE kind = 'DUPLICATE_CHECK'`);
    expect(ev.rows[0]).toMatchObject({ user_id: "second", outcome: "FLAGGED", reason_code: "IDENTITY_NUMBER_REUSED" });
  });

  it("does not flag different identities", async () => {
    await verifiedUser("a", BVN_A);
    await verifiedUser("b", BVN_B);
    await confirm("a");
    await confirm("b");
    const { rows } = await client.query<any>(`SELECT count(*)::int AS n FROM identity_records WHERE duplicate_flagged_at IS NOT NULL`);
    expect(rows[0].n).toBe(0);
  });

  it("ignores a closed account holding the same BVN (customer who closed and re-onboarded)", async () => {
    await verifiedUser("closed", BVN_A);
    await confirm("closed");
    await client.query(`UPDATE users SET deletion_state = 'RESTRICTED' WHERE id = 'closed'`);
    await verifiedUser("new", BVN_A);
    await confirm("new");
    const { rows } = await client.query<any>(`SELECT duplicate_flagged_at FROM identity_records WHERE user_id = 'new'`);
    expect(rows[0].duplicate_flagged_at).toBeNull();
  });

  it("staff can clear a reviewed flag; the same pair is not raised again, a new match still is", async () => {
    await verifiedUser("first", BVN_A);
    await confirm("first");
    await verifiedUser("second", BVN_A);
    await confirm("second");
    expect(await vault.clearDuplicateFlag("second")).toBe(true);
    await confirm("second");
    let { rows } = await client.query<any>(`SELECT duplicate_flagged_at, duplicate_reviewed_user_id FROM identity_records WHERE user_id = 'second'`);
    expect(rows[0]).toMatchObject({ duplicate_flagged_at: null, duplicate_reviewed_user_id: "first" });

    await verifiedUser("third", BVN_A);
    await confirm("third");
    // The cleared account is re-flagged by a new match (third), not by the reviewed pair (first).
    ({ rows } = await client.query<any>(`SELECT duplicate_of_user_id FROM identity_records WHERE user_id = 'second'`));
    expect(rows[0].duplicate_of_user_id).toBe("third");
    ({ rows } = await client.query<any>(`SELECT duplicate_flagged_at FROM identity_records WHERE user_id = 'third'`));
    expect(rows[0].duplicate_flagged_at).not.toBeNull();
    expect(await vault.clearDuplicateFlag("nobody")).toBe(false);
  });

  it("flags once, not on every confirmation", async () => {
    await verifiedUser("first", BVN_A);
    await verifiedUser("second", BVN_A);
    await confirm("first");
    await confirm("second");
    await confirm("second");
    const ev = await client.query<any>(`SELECT count(*)::int AS n FROM identity_verification_events WHERE kind = 'DUPLICATE_CHECK'`);
    expect(ev.rows[0].n).toBe(1);
  });
});

describe("staff search and detail are masked", () => {
  it("finds a customer by full BVN through the blind index and returns only the masked number", async () => {
    await verifiedUser("u1", BVN_A);
    await confirm("u1");
    const results = await vault.searchIdentityRecords({ identityNumber: BVN_A });
    expect(results).toHaveLength(1);
    expect(results[0].userId).toBe("u1");
    expect(results[0].bvn.maskedNumber).toBe("•••••••5678");
    expect(JSON.stringify(results)).not.toContain(BVN_A);
    expect(results[0].email).not.toBe("u1@example.com");
  });

  it("requires an exact email — a prefix finds nothing", async () => {
    await verifiedUser("u1", BVN_A);
    await confirm("u1");
    expect(await vault.searchIdentityRecords({ email: "u1@" })).toHaveLength(0);
    expect(await vault.searchIdentityRecords({ email: "U1@example.com" })).toHaveLength(1);
  });

  it("treats LIKE wildcards literally — % and _ cannot walk the customer base", async () => {
    await verifiedUser("u1", BVN_A);
    await confirm("u1");
    expect(await vault.searchIdentityRecords({ email: "%@%" })).toHaveLength(0);
    expect(await vault.searchIdentityRecords({ email: "u_@example.com" })).toHaveLength(0);
    expect(await vault.searchIdentityRecords({ email: "%" })).toHaveLength(0);
  });

  it("a simulated (sandbox test-mode) grant never becomes a vault record", async () => {
    await client.query(
      `INSERT INTO users (id, identity_status, bvn_verified, bvn_encrypted, kyc_tier) VALUES ('sim', 'SIMULATED', true, $1, 1)`,
      [encryptPii(BVN_B)],
    );
    expect(await confirm("sim")).toEqual({ status: "REFUSED", reason: "SIMULATED" });
    const { rows } = await client.query<any>(`SELECT count(*)::int AS n FROM identity_records WHERE user_id = 'sim'`);
    expect(rows[0].n).toBe(0);
  });

  it("refuses an empty search instead of returning the whole table", async () => {
    await verifiedUser("u1", BVN_A);
    await confirm("u1");
    expect(await vault.searchIdentityRecords({})).toHaveLength(0);
  });

  it("returns detail with events and no full number", async () => {
    await verifiedUser("u1", BVN_A);
    await confirm("u1");
    const detail = await vault.getIdentityRecordDetail("u1");
    expect(detail?.events.length).toBe(1);
    expect(JSON.stringify(detail)).not.toContain(BVN_A);
  });

  it("lists verification failures only", async () => {
    await verifiedUser("u1", BVN_A);
    await vault.recordVerificationEvent({ userId: "u1", kind: "BVN", provider: "9psb", outcome: "PASSED", environment: "SANDBOX" });
    await vault.recordVerificationEvent({ userId: "u1", kind: "BVN", provider: "9psb", outcome: "FAILED", reasonCode: "NOT_VERIFIED", environment: "SANDBOX" });
    const failures = await vault.listVerificationFailures();
    expect(failures).toHaveLength(1);
    expect(failures[0].reasonCode).toBe("NOT_VERIFIED");
  });
});

describe("the staff access log is append-only", () => {
  it("refuses UPDATE and DELETE from ordinary code", async () => {
    await vault.recordIdentityAccess({ id: "staff-1", email: null, ip: null }, { action: "SEARCH" });
    await expect(client.query(`UPDATE identity_access_logs SET action = 'X'`)).rejects.toThrow(/append-only/);
    await expect(client.query(`DELETE FROM identity_access_logs`)).rejects.toThrow(/retention purge/);
    const { rows } = await client.query<any>(`SELECT count(*)::int AS n FROM identity_access_logs`);
    expect(rows[0].n).toBe(1);
  });
});

describe("Tier 1 durability: the BVN confirmation sweeper", () => {
  beforeEach(async () => {
    // The vault "went live" a day ago; sessions in these tests are verified after that.
    await client.query(`UPDATE identity_vault_meta SET value = now() - interval '1 day' WHERE key = 'installed_at'`);
  });

  it("never replays an attempt whose 9PSB answer was a DIFFERENT BVN (mismatch-flagged)", async () => {
    await verifiedUser("mm", BVN_A);
    await client.query(`INSERT INTO identity_verification_sessions (user_id, transaction_ref, status, updated_at) VALUES ('mm', 'PP-MM', 'VERIFIED', now() - interval '10 minutes')`);
    await vault.recordUnconfirmedOutcome({ userId: "mm", kind: "BVN", providerRef: "PP-MM", outcome: "FLAGGED", reasonCode: "PROVIDER_NUMBER_MISMATCH", dedupeKey: "BVN:PASSED:PP-MM:mismatch" });
    expect(await vault.sweepMissingBvnConfirmations()).toBe(0);
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_records WHERE user_id = 'mm'`)).rows[0].n).toBe(0);
  });

  it("does not relabel a pre-vault verification as a live 9PSB response (that is the backfill's job)", async () => {
    await verifiedUser("old", BVN_A);
    await client.query(`INSERT INTO identity_verification_sessions (user_id, transaction_ref, status, updated_at) VALUES ('old', 'PP-OLD', 'VERIFIED', now() - interval '30 days')`);
    expect(await vault.sweepMissingBvnConfirmations()).toBe(0);
  });

  it("records a refusal once, so a permanently refused attempt is not re-picked every run", async () => {
    await client.query(`INSERT INTO users (id, identity_status, bvn_verified, bvn_encrypted) VALUES ('nokey', 'VERIFIED', true, 'not-a-ciphertext')`);
    await client.query(`INSERT INTO identity_verification_sessions (user_id, transaction_ref, status, updated_at) VALUES ('nokey', 'PP-NK', 'VERIFIED', now() - interval '10 minutes')`);
    expect(await vault.sweepMissingBvnConfirmations()).toBe(0);
    const ev = await client.query<any>(`SELECT reason_code FROM identity_verification_events WHERE user_id = 'nokey'`);
    expect(ev.rows).toEqual([{ reason_code: "SWEEP_REFUSED_NO_NUMBER_ON_FILE" }]);
    await vault.sweepMissingBvnConfirmations();
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_verification_events WHERE user_id = 'nokey'`)).rows[0].n).toBe(1);
  });

  it("replays a 9PSB SUCCESS whose vault write was lost, once", async () => {
    await verifiedUser("lost", BVN_A);
    await client.query(
      `INSERT INTO identity_verification_sessions (user_id, transaction_ref, status, updated_at) VALUES ('lost', 'PP-ID-LOST', 'VERIFIED', now() - interval '10 minutes')`,
    );
    expect(await vault.sweepMissingBvnConfirmations()).toBe(1);
    const { rows } = await client.query<any>(`SELECT bvn_status, bvn_provider_ref, bvn_confirmation_source FROM identity_records WHERE user_id = 'lost'`);
    expect(rows[0]).toEqual({ bvn_status: "VERIFIED", bvn_provider_ref: "PP-ID-LOST", bvn_confirmation_source: "PROVIDER_RESPONSE" });
    expect(await vault.sweepMissingBvnConfirmations()).toBe(0);
  });

  it("does not touch a session that is not VERIFIED, too fresh, or a simulated grant", async () => {
    await verifiedUser("pend", BVN_A);
    await client.query(`INSERT INTO identity_verification_sessions (user_id, transaction_ref, status, updated_at) VALUES ('pend', 'R1', 'PENDING_OTP', now() - interval '1 hour')`);
    await verifiedUser("fresh", BVN_B);
    await client.query(`INSERT INTO identity_verification_sessions (user_id, transaction_ref, status) VALUES ('fresh', 'R2', 'VERIFIED')`);
    await client.query(`INSERT INTO users (id, identity_status, bvn_verified, bvn_encrypted) VALUES ('sim2', 'SIMULATED', true, $1)`, [encryptPii("22299990000")]);
    await client.query(`INSERT INTO identity_verification_sessions (user_id, transaction_ref, status, updated_at) VALUES ('sim2', 'R3', 'VERIFIED', now() - interval '1 hour')`);
    expect(await vault.sweepMissingBvnConfirmations()).toBe(0);
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_records`)).rows[0].n).toBe(0);
  });

  it("the route's write and the sweeper share one key: replaying after the route wrote is a no-op", async () => {
    await verifiedUser("both", BVN_A);
    await client.query(`INSERT INTO identity_verification_sessions (user_id, transaction_ref, status, updated_at) VALUES ('both', 'PP-ID-B', 'VERIFIED', now() - interval '10 minutes')`);
    await vault.recordConfirmedVerification({ userId: "both", kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: "PP-ID-B", dedupeKey: "BVN:PASSED:PP-ID-B" });
    expect(await vault.sweepMissingBvnConfirmations()).toBe(0);
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_verification_events WHERE kind = 'BVN' AND outcome = 'PASSED'`)).rows[0].n).toBe(1);
  });
});

describe("erased customers", () => {
  it("a late decline or review writes no history after erasure", async () => {
    await verifiedUser("gone2", BVN_A);
    await confirm("gone2");
    await client.query(`UPDATE identity_records SET erased_at = now() WHERE user_id = 'gone2'`);
    await client.query(`DELETE FROM identity_verification_events WHERE user_id = 'gone2'`);
    expect(await vault.recordUnconfirmedOutcome({ userId: "gone2", kind: "NIN", outcome: "FAILED", dedupeKey: "late" })).toBe(false);
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_verification_events WHERE user_id = 'gone2'`)).rows[0].n).toBe(0);
  });

  it("a late confirmation writes nothing — not even history — after erasure", async () => {
    await verifiedUser("gone", BVN_A);
    await confirm("gone");
    await client.query(`UPDATE identity_records SET erased_at = now() WHERE user_id = 'gone'`);
    await client.query(`DELETE FROM identity_verification_events WHERE user_id = 'gone'`);
    expect(await confirm("gone")).toEqual({ status: "REFUSED", reason: "ERASED" });
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_verification_events WHERE user_id = 'gone'`)).rows[0].n).toBe(0);
  });
});
