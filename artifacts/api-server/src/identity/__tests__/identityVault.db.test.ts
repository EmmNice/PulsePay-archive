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

describe("syncing the vault from the authoritative KYC columns", () => {
  it("creates a record with status, last four digits and a blind index", async () => {
    await verifiedUser("u1", BVN_A);
    await vault.syncIdentityRecordFromUser("u1", {
      bvnProviderRef: "PSB-REF-1",
      event: { kind: "BVN", provider: "9psb", providerRef: "PSB-REF-1", outcome: "PASSED" },
    });
    const { rows } = await client.query<any>(`SELECT * FROM identity_records WHERE user_id = 'u1'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].kyc_status).toBe("VERIFIED");
    expect(rows[0].bvn_status).toBe("VERIFIED");
    expect(rows[0].bvn_last4).toBe("5678");
    expect(rows[0].bvn_index).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].bvn_provider_ref).toBe("PSB-REF-1");
    expect(rows[0].product_scope).toBe("pulsepay");

    const events = await client.query<any>(`SELECT * FROM identity_verification_events WHERE user_id = 'u1'`);
    expect(events.rows[0]).toMatchObject({ kind: "BVN", outcome: "PASSED", provider: "9psb", environment: "SANDBOX" });
  });

  it("never stores the full BVN anywhere in the identity tables", async () => {
    await verifiedUser("u1", BVN_A);
    await vault.syncIdentityRecordFromUser("u1", {
      event: { kind: "BVN", provider: "9psb", outcome: "PASSED" },
    });
    await vault.recordIdentityAccess({ id: "staff-1", email: "s@pulsepay.test", ip: null }, { action: "VIEW_RECORD", targetUserId: "u1", reason: "testing exposure" });
    const dump = await dumpIdentityTables(client);
    expect(dump).not.toContain(BVN_A);
    expect(dump).toContain("5678");
  });

  it("labels a sandbox-test-mode grant as SIMULATED, never as a real verification", async () => {
    await client.query(
      `INSERT INTO users (id, identity_status, bvn_verified, bvn_encrypted, kyc_tier) VALUES ('sim', 'SIMULATED', true, $1, 1)`,
      [encryptPii(BVN_A)],
    );
    await vault.syncIdentityRecordFromUser("sim", { event: { kind: "BVN", provider: "simulated", outcome: "PASSED" } });
    const { rows } = await client.query<any>(`SELECT environment FROM identity_verification_events WHERE user_id = 'sim'`);
    expect(rows[0].environment).toBe("SIMULATED");
  });

  it("is idempotent and keeps the first verification time", async () => {
    await verifiedUser("u1", BVN_A);
    await vault.syncIdentityRecordFromUser("u1");
    const first = await client.query<any>(`SELECT bvn_verified_at FROM identity_records`);
    await new Promise((r) => setTimeout(r, 5));
    await vault.syncIdentityRecordFromUser("u1");
    const second = await client.query<any>(`SELECT count(*)::int AS n, max(bvn_verified_at) AS at FROM identity_records`);
    expect(second.rows[0].n).toBe(1);
    expect(new Date(second.rows[0].at).getTime()).toBe(new Date(first.rows[0].bvn_verified_at).getTime());
  });

  it("does nothing for an unknown user and never throws from the safe wrapper", async () => {
    await vault.syncIdentityRecordFromUser("ghost");
    expect(() => vault.syncIdentityRecordSafely("ghost")).not.toThrow();
    const { rows } = await client.query<any>(`SELECT count(*)::int AS n FROM identity_records`);
    expect(rows[0].n).toBe(0);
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
    await vault.syncIdentityRecordFromUser("first");
    await verifiedUser("second", BVN_A);
    await vault.syncIdentityRecordFromUser("second");

    const { rows } = await client.query<any>(`SELECT user_id, duplicate_of_user_id FROM identity_records ORDER BY user_id`);
    const second = rows.find((r) => r.user_id === "second");
    expect(second.duplicate_of_user_id).toBe("first");
    expect(securityEvents.map((e) => e.type)).toContain("identity_duplicate_detected");
    const ev = await client.query<any>(`SELECT * FROM identity_verification_events WHERE kind = 'DUPLICATE_CHECK'`);
    expect(ev.rows[0]).toMatchObject({ user_id: "second", outcome: "FLAGGED", reason_code: "IDENTITY_NUMBER_REUSED" });
  });

  it("does not flag different identities", async () => {
    await verifiedUser("a", BVN_A);
    await verifiedUser("b", BVN_B);
    await vault.syncIdentityRecordFromUser("a");
    await vault.syncIdentityRecordFromUser("b");
    const { rows } = await client.query<any>(`SELECT count(*)::int AS n FROM identity_records WHERE duplicate_flagged_at IS NOT NULL`);
    expect(rows[0].n).toBe(0);
  });

  it("ignores a closed account holding the same BVN (customer who closed and re-onboarded)", async () => {
    await verifiedUser("closed", BVN_A);
    await vault.syncIdentityRecordFromUser("closed");
    await client.query(`UPDATE users SET deletion_state = 'RESTRICTED' WHERE id = 'closed'`);
    await verifiedUser("new", BVN_A);
    await vault.syncIdentityRecordFromUser("new");
    const { rows } = await client.query<any>(`SELECT duplicate_flagged_at FROM identity_records WHERE user_id = 'new'`);
    expect(rows[0].duplicate_flagged_at).toBeNull();
  });

  it("staff can clear a reviewed flag; the same pair is not raised again, a new match still is", async () => {
    await verifiedUser("first", BVN_A);
    await vault.syncIdentityRecordFromUser("first");
    await verifiedUser("second", BVN_A);
    await vault.syncIdentityRecordFromUser("second");
    expect(await vault.clearDuplicateFlag("second")).toBe(true);
    await vault.syncIdentityRecordFromUser("second");
    let { rows } = await client.query<any>(`SELECT duplicate_flagged_at, duplicate_reviewed_user_id FROM identity_records WHERE user_id = 'second'`);
    expect(rows[0]).toMatchObject({ duplicate_flagged_at: null, duplicate_reviewed_user_id: "first" });

    await verifiedUser("third", BVN_A);
    await vault.syncIdentityRecordFromUser("third");
    await vault.syncIdentityRecordFromUser("second");
    ({ rows } = await client.query<any>(`SELECT duplicate_of_user_id FROM identity_records WHERE user_id = 'second'`));
    expect(rows[0].duplicate_of_user_id).toBe("third");
    expect(await vault.clearDuplicateFlag("nobody")).toBe(false);
  });

  it("flags once, not on every sync", async () => {
    await verifiedUser("first", BVN_A);
    await verifiedUser("second", BVN_A);
    await vault.syncIdentityRecordFromUser("first");
    await vault.syncIdentityRecordFromUser("second");
    await vault.syncIdentityRecordFromUser("second");
    const ev = await client.query<any>(`SELECT count(*)::int AS n FROM identity_verification_events WHERE kind = 'DUPLICATE_CHECK'`);
    expect(ev.rows[0].n).toBe(1);
  });
});

describe("staff search and detail are masked", () => {
  it("finds a customer by full BVN through the blind index and returns only the masked number", async () => {
    await verifiedUser("u1", BVN_A);
    await vault.syncIdentityRecordFromUser("u1");
    const results = await vault.searchIdentityRecords({ identityNumber: BVN_A });
    expect(results).toHaveLength(1);
    expect(results[0].userId).toBe("u1");
    expect(results[0].bvn.maskedNumber).toBe("•••••••5678");
    expect(JSON.stringify(results)).not.toContain(BVN_A);
    expect(results[0].email).not.toBe("u1@example.com");
  });

  it("requires an exact email — a prefix finds nothing", async () => {
    await verifiedUser("u1", BVN_A);
    await vault.syncIdentityRecordFromUser("u1");
    expect(await vault.searchIdentityRecords({ email: "u1@" })).toHaveLength(0);
    expect(await vault.searchIdentityRecords({ email: "U1@example.com" })).toHaveLength(1);
  });

  it("treats LIKE wildcards literally — % and _ cannot walk the customer base", async () => {
    await verifiedUser("u1", BVN_A);
    await vault.syncIdentityRecordFromUser("u1");
    expect(await vault.searchIdentityRecords({ email: "%@%" })).toHaveLength(0);
    expect(await vault.searchIdentityRecords({ email: "u_@example.com" })).toHaveLength(0);
    expect(await vault.searchIdentityRecords({ email: "%" })).toHaveLength(0);
  });

  it("labels a simulated grant's verifier as simulated, not 9PSB", async () => {
    await client.query(
      `INSERT INTO users (id, identity_status, bvn_verified, bvn_encrypted, kyc_tier) VALUES ('sim', 'SIMULATED', true, $1, 1)`,
      [encryptPii(BVN_B)],
    );
    await vault.syncIdentityRecordFromUser("sim");
    const { rows } = await client.query<any>(`SELECT bvn_provider FROM identity_records WHERE user_id = 'sim'`);
    expect(rows[0].bvn_provider).toBe("simulated");
  });

  it("refuses an empty search instead of returning the whole table", async () => {
    await verifiedUser("u1", BVN_A);
    await vault.syncIdentityRecordFromUser("u1");
    expect(await vault.searchIdentityRecords({})).toHaveLength(0);
  });

  it("returns detail with events and no full number", async () => {
    await verifiedUser("u1", BVN_A);
    await vault.syncIdentityRecordFromUser("u1", { event: { kind: "BVN", provider: "9psb", outcome: "PASSED" } });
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
