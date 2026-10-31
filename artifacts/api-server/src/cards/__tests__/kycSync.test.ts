import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const fakeCrypto = {
  decryptPii: (ciphertext: string) => {
    if (ciphertext === "CORRUPT") throw new Error("bad decrypt");
    return ciphertext.replace(/^enc:/, "");
  },
  encryptPii: (plain: string) => `enc:${plain}`,
  looksLikePiiCiphertext: (value: string) => value.startsWith("enc:") || value === "CORRUPT",
  assertKycEncryptionConfigured: () => {},
};

vi.mock("../../kyc", () => fakeCrypto);
vi.mock("../../piiCrypto", () => fakeCrypto);

const issuer = {
  configured: true,
  verifyAuthentication: vi.fn(),
  createCustomer: vi.fn(),
  findCustomerByExactMatch: vi.fn(),
  submitCustomerKyc: vi.fn(),
  getCustomer: vi.fn(),
};

vi.mock("../issuer", () => ({
  cardIssuerFor: () => issuer,
  cardIssuerName: () => "swerv",
  cardIssuingConfigured: () => issuer.configured,
  defaultCardIssuerCurrency: () => "USD",
}));

const kycSync = await import("../kycSync.js");
const { TRANSITIONAL_APPROVED_KYC_REPAIR_SQL } = await import("../../migrate_swerv.js");

const USER = "user-1";

async function resetDb() {
  await client.exec(`
    DROP TABLE IF EXISTS card_kyc_sync;
    DROP TABLE IF EXISTS provider_customers;
    DROP TABLE IF EXISTS users;

    CREATE TABLE users (
      id varchar PRIMARY KEY,
      first_name varchar,
      last_name varchar,
      middle_name varchar,
      email varchar,
      phone varchar,
      kyc_tier integer NOT NULL DEFAULT 0,
      bvn_verified boolean NOT NULL DEFAULT false,
      nin_verified boolean NOT NULL DEFAULT false,
      date_of_birth varchar,
      date_of_birth_encrypted text,
      gender varchar,
      place_of_birth varchar,
      street_address text,
      city varchar,
      state varchar,
      lga varchar,
      address text,
      bvn_encrypted text,
      nin_encrypted text,
      kyc_id_type text,
      kyc_id_number_encrypted text,
      identity_status varchar,
      kyc_status varchar,
      updated_at timestamp,
      postal_code                   varchar
    );

    CREATE TABLE provider_customers (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      provider text NOT NULL,
      provider_customer_id text NOT NULL,
      status text,
      tier text,
      synced_kyc_tier integer,
      card_eligible boolean,
      last_synced_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX provider_customers_user_provider_idx
      ON provider_customers (user_id, provider);

    -- The UNIQUE index below is the idempotency guarantee under test.
    CREATE TABLE card_kyc_sync (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      provider text NOT NULL,
      tier integer NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp NOT NULL DEFAULT now(),
      claim_token uuid,
      lease_expires_at timestamp,
      provider_call_started_at timestamp,
      provider_accepted_at timestamp,
      customer_create_started_at timestamp,
      customer_create_accepted_at timestamp,
      review_after timestamp,
      last_error text,
      operation text,
      synced_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX card_kyc_sync_user_provider_tier_idx
      ON card_kyc_sync (user_id, provider, tier);
  `);
}

async function seedUser(over: Record<string, string | number | boolean | null> = {}) {
  const row: Record<string, string | number | boolean | null> = {
    id: USER,
    first_name: "Jane",
    last_name: "Doe",
    email: "jane@example.com",
    phone: "08012345678",
    kyc_tier: 2,
    bvn_verified: true,
    nin_verified: true,
    date_of_birth: null,
    date_of_birth_encrypted: "enc:1994-04-12",
    gender: "female",
    identity_status: "VERIFIED",
    bvn_encrypted: "enc:22222222222",
    kyc_id_type: "1",
    kyc_id_number_encrypted: "enc:12345678901",
    street_address: "12 Admiralty Way",
    city: "Lagos",
    state: "Lagos",
    lga: "Eti-Osa",
    postal_code: "101233",
    ...over,
  };
  const cols = Object.keys(row);
  const vals = cols
    .map((c) => (row[c] === null ? "NULL" : typeof row[c] === "string" ? `'${row[c]}'` : String(row[c])))
    .join(", ");
  await client.exec(`INSERT INTO users (${cols.join(", ")}) VALUES (${vals});`);
}

async function rows(sql: string): Promise<Record<string, unknown>[]> {
  const r = await client.query(sql);
  return r.rows as Record<string, unknown>[];
}

beforeAll(resetDb);
beforeEach(async () => {
  await resetDb();
  vi.clearAllMocks();
  delete (issuer as any).submitCustomerKycOnly;
  issuer.configured = true;
  issuer.verifyAuthentication.mockResolvedValue(undefined);
  issuer.createCustomer.mockResolvedValue({
    customerId: "cus_1",
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    status: "PENDING",
    cardEligible: false,
  });
  issuer.findCustomerByExactMatch.mockReset().mockResolvedValue(null);
  issuer.submitCustomerKyc.mockResolvedValue({
    customerId: "cus_1",
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    status: "APPROVED",
    cardEligible: true,
    providerTier: "2",
  });
  issuer.getCustomer.mockResolvedValue({
    customerId: "cus_1",
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    status: "PENDING",
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("the verified-data rule", () => {
  it("refuses a SIMULATED identity, distinguishably from a provider fault", async () => {
    await seedUser({ identity_status: "SIMULATED" });
    const result = await kycSync.buildVerifiedProfile(USER, 1);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.refusal).toBe("identity_simulated");
  });

  it("refuses when the identity was never verified at all", async () => {
    await seedUser({ bvn_verified: false, identity_status: null });
    const result = await kycSync.buildVerifiedProfile(USER, 1);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.refusal).toBe("identity_not_verified");
  });

  it("refuses a tier the user has not actually reached", async () => {
    await seedUser({ kyc_tier: 1 });
    const result = await kycSync.buildVerifiedProfile(USER, 2);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.refusal).toBe("tier_not_reached");
  });

  it("omits the identity document below Tier 2, because none was verified", async () => {
    await seedUser({ kyc_tier: 1 });
    const result = await kycSync.buildVerifiedProfile(USER, 1);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.profile.documentNumber).toBeUndefined();
    expect(result.profile.documentType).toBeUndefined();
    expect(result.profile.bvn).toBe("22222222222");
  });

  it("includes the identity document from Tier 2 up", async () => {
    await seedUser();
    const result = await kycSync.buildVerifiedProfile(USER, 2);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.profile.documentNumber).toBe("12345678901");
    expect(result.profile.documentType).toBe("NIN");
  });

  it("refuses Tier 2 when no verified document is stored", async () => {
    await seedUser({ kyc_id_number_encrypted: null, nin_encrypted: null });
    const result = await kycSync.buildVerifiedProfile(USER, 2);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.refusal).toBe("missing_document");
  });

  it("refuses Tier 3 without a structured address, since Tier 3 IS the address", async () => {
    await seedUser({ kyc_tier: 3, street_address: null, city: null, state: null });
    const result = await kycSync.buildVerifiedProfile(USER, 3);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.refusal).toBe("missing_address");
  });

  it("omits the address below Tier 3 rather than refusing", async () => {
    await seedUser({ street_address: null, city: null, state: null });
    const result = await kycSync.buildVerifiedProfile(USER, 2);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.profile.address).toBeUndefined();
  });

  it.each([
    ["1", "NIN"],
    ["2", "DRIVERS_LICENSE"],
    ["3", "VOTERS_CARD"],
    ["4", "PASSPORT"],
  ])("maps 9PSB id type %o to %o", async (code, expected) => {
    await seedUser({ kyc_id_type: code });
    const result = await kycSync.buildVerifiedProfile(USER, 2);
    if (!result.ok) throw new Error("expected success");
    expect(result.profile.documentType).toBe(expected);
  });

  it("survives a BVN that cannot be decrypted, sending the rest", async () => {
    await seedUser({ bvn_encrypted: "CORRUPT" });
    const result = await kycSync.buildVerifiedProfile(USER, 2);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.profile.bvn).toBeUndefined();
    expect(result.profile.firstName).toBe("Jane");
  });

  it("refuses a user who does not exist", async () => {
    const result = await kycSync.buildVerifiedProfile("nobody", 1);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.refusal).toBe("user_not_found");
  });
});

describe("PII never reaches a log", () => {
  it("describeProfileForLog reports presence, never values", async () => {
    await seedUser();
    const result = await kycSync.buildVerifiedProfile(USER, 2);
    if (!result.ok) throw new Error("expected success");

    const described = JSON.stringify(kycSync.describeProfileForLog(result.profile));
    expect(described).not.toContain("22222222222");
    expect(described).not.toContain("12345678901");
    expect(described).not.toContain("1994-04-12");
    expect(described).toContain("hasBvn");
    expect(described).toContain("hasDocument");
  });
});

describe("enqueue", () => {
  it("queues a syncable tier", async () => {
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2, reason: "test" });
    const queued = await rows("SELECT * FROM card_kyc_sync");
    expect(queued).toHaveLength(1);
    expect(queued[0].tier).toBe(2);
    expect(queued[0].status).toBe("pending");
    expect(queued[0].provider).toBe("swerv");
  });

  it("is idempotent — one row however many times approval is observed", async () => {
    for (let i = 0; i < 5; i += 1) {
      await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });
    }
    expect(await rows("SELECT * FROM card_kyc_sync")).toHaveLength(1);
  });

  it("is idempotent under concurrency, because the index is the guarantee", async () => {
    await Promise.all(
      Array.from({ length: 6 }, () => kycSync.enqueueCardKycSync({ userId: USER, tier: 2 })),
    );
    expect(await rows("SELECT * FROM card_kyc_sync")).toHaveLength(1);
  });

  it("keeps tiers separate", async () => {
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 3 });
    expect(await rows("SELECT * FROM card_kyc_sync")).toHaveLength(3);
  });

  it("ignores tier 0, which has nothing verified to send", async () => {
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 0 });
    expect(await rows("SELECT * FROM card_kyc_sync")).toHaveLength(0);
  });

  it("records the row as skipped when no issuer is configured", async () => {
    issuer.configured = false;
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });
    const queued = await rows("SELECT * FROM card_kyc_sync");
    expect(queued[0].status).toBe("skipped");
  });

  it("NEVER throws, so a KYC approval cannot be broken by the card provider", async () => {
    await client.exec(`DROP TABLE card_kyc_sync;`);
    await expect(
      kycSync.enqueueCardKycSync({ userId: USER, tier: 2 }),
    ).resolves.toBeUndefined();
  });

  it("backfills every tier the user already holds", async () => {
    await seedUser({ kyc_tier: 3 });
    await kycSync.enqueueAllApprovedTiers(USER, "admin_override");
    const queued = await rows("SELECT tier FROM card_kyc_sync ORDER BY tier");
    expect(queued.map((r) => Number(r.tier))).toEqual([1, 2, 3]);
  });

  it("backfills nothing for an unverified user", async () => {
    await seedUser({ kyc_tier: 0 });
    await kycSync.enqueueAllApprovedTiers(USER);
    expect(await rows("SELECT * FROM card_kyc_sync")).toHaveLength(0);
  });
});

describe("drain", () => {
  it("creates the issuer customer on the first sync", async () => {
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });

    const stats = await kycSync.drainCardKycSync();

    expect(stats.synced).toBe(1);
    expect(issuer.createCustomer).toHaveBeenCalledTimes(1);
    const mapping = await rows("SELECT * FROM provider_customers");
    expect(mapping[0].provider_customer_id).toBe("cus_1");
    expect(Number(mapping[0].synced_kyc_tier)).toBe(1);
    const [queue] = await rows("SELECT customer_create_started_at,customer_create_accepted_at,operation FROM card_kyc_sync");
    expect(queue.customer_create_started_at).toBeTruthy();
    expect(queue.customer_create_accepted_at).toBeTruthy();
    expect(queue.operation).toBe("create_customer");
  });

  it("submits KYC against the existing customer on later tiers", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier)
      VALUES ('${USER}', 'swerv', 'cus_1', 1);
    `);
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });

    await kycSync.drainCardKycSync();

    expect(issuer.createCustomer).not.toHaveBeenCalled();
    expect(issuer.submitCustomerKyc).toHaveBeenCalledTimes(1);
    const [{ profile }] = issuer.submitCustomerKyc.mock.calls[0];
    expect(profile.tier).toBe(2);
    expect(profile.documentNumber).toBe("12345678901");
  });

  it("records the issuer's eligibility verdict, not our assumption", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id) VALUES ('${USER}', 'swerv', 'cus_1');
    `);
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });

    await kycSync.drainCardKycSync();

    const [mapping] = await rows("SELECT * FROM provider_customers");
    expect(mapping.card_eligible).toBe(true);
    expect(Number(mapping.synced_kyc_tier)).toBe(2);
  });

  it("marks a row synced so it is never sent twice", async () => {
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });

    await kycSync.drainCardKycSync();
    await kycSync.drainCardKycSync();

    expect(issuer.createCustomer).toHaveBeenCalledTimes(1);
    const [row] = await rows("SELECT * FROM card_kyc_sync");
    expect(row.status).toBe("synced");
    expect(row.synced_at).not.toBeNull();
  });

  it("retries with backoff when the issuer fails", async () => {
    await seedUser();
    issuer.createCustomer.mockRejectedValueOnce(new Error("provider 503"));
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });

    const stats = await kycSync.drainCardKycSync();

    expect(stats.retried).toBe(1);
    const [row] = await rows("SELECT * FROM card_kyc_sync");
    expect(row.status).toBe("failed");
    expect(Number(row.attempts)).toBe(1);
    expect(String(row.last_error)).toContain("503");
    expect(new Date(String(row.next_attempt_at)).getTime()).toBeGreaterThan(Date.now());
  });

  it("does not pick up a row whose retry is not yet due", async () => {
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });
    await client.exec(
      `UPDATE card_kyc_sync SET status = 'failed', next_attempt_at = now() + interval '1 hour';`,
    );

    const stats = await kycSync.drainCardKycSync();

    expect(stats.considered).toBe(0);
    expect(issuer.createCustomer).not.toHaveBeenCalled();
  });

  it("abandons after the attempt budget and says so", async () => {
    await seedUser();
    issuer.createCustomer.mockRejectedValue(new Error("permanently rejected"));
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });
    await client.exec(`UPDATE card_kyc_sync SET attempts = 11;`);

    const stats = await kycSync.drainCardKycSync();

    expect(stats.abandoned).toBe(1);
    const [row] = await rows("SELECT * FROM card_kyc_sync");
    expect(row.status).toBe("abandoned");
  });

  it("skips — rather than retries — a refusal, because retrying cannot change it", async () => {
    await seedUser({ identity_status: "SIMULATED" });
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });

    const stats = await kycSync.drainCardKycSync();

    expect(stats.skipped).toBe(1);
    const [row] = await rows("SELECT * FROM card_kyc_sync");
    expect(row.status).toBe("skipped");
    expect(String(row.last_error)).toContain("identity_simulated");
    expect(issuer.createCustomer).not.toHaveBeenCalled();
  });

  it("skips when the issuer has no customer-KYC concept", async () => {
    const { UnsupportedOperationError } = await import("../../payment/types/errors.js");
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id) VALUES ('${USER}', 'swerv', 'cus_1');
    `);
    issuer.submitCustomerKyc.mockRejectedValueOnce(
      new UnsupportedOperationError("swerv", "submitCustomerKyc"),
    );
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });

    const stats = await kycSync.drainCardKycSync();

    expect(stats.skipped).toBe(1);
    expect(stats.retried).toBe(0);
  });

  it("never throws, because a cron job must not take anything down with it", async () => {
    await client.exec(`DROP TABLE card_kyc_sync;`);
    await expect(kycSync.drainCardKycSync()).resolves.toMatchObject({ considered: 0 });
  });

  it("processes tiers in order, so the customer exists before KYC is attached", async () => {
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });

    await kycSync.drainCardKycSync();

    expect(issuer.createCustomer).toHaveBeenCalledTimes(1);
    expect(issuer.submitCustomerKyc).toHaveBeenCalledTimes(1);
    const done = await rows("SELECT tier, status FROM card_kyc_sync ORDER BY tier");
    expect(done.map((r) => r.status)).toEqual(["synced", "synced"]);
  });

  it("never logs the BVN or the document number", async () => {
    const logSpy = vi.spyOn(console, "log");
    const errSpy = vi.spyOn(console, "error");
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });
    await kycSync.drainCardKycSync();

    const logged = [...logSpy.mock.calls, ...errSpy.mock.calls].flat().join(" ");
    expect(logged).not.toContain("22222222222");
    expect(logged).not.toContain("12345678901");
  });
});

describe("USD card eligibility", () => {
  it("refuses below Tier 2, the full-KYC threshold", async () => {
    await seedUser({ kyc_tier: 1 });
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("KYC_TIER_REQUIRED");
    expect(e.requiredTier).toBe(2);
  });

  it("refuses when the issuer holds no customer yet", async () => {
    await seedUser();
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_CUSTOMER_MISSING");
    expect(e.retryable).toBe(true);
  });

  it("stops the spinner when a missing issuer customer has terminal durable KYC work", async () => {
    await seedUser({ identity_status: "SIMULATED" });
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'skipped', 1, now(),
              'identity_simulated: provider submission is prohibited', now(), now());
    `);

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(e).toMatchObject({
      eligible: false,
      code: "ISSUER_KYC_ACTION_REQUIRED",
      terminal: true,
      retryable: false,
    });
    expect(e.message).toMatch(/support/i);
  });

  it("never exposes a durable KYC refusal to the customer or logs identity values", async () => {
    await seedUser({ identity_status: "SIMULATED" });
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'needs_review', 12, now(),
              'missing_document: NIN 12345678901 must not leave this row', now(), now());
    `);

    const e = await kycSync.cardEligibilityFor(USER, "USD");
    const warned = vi.mocked(console.warn).mock.calls.flat().join(" ");

    expect(e.code).toBe("ISSUER_KYC_ACTION_REQUIRED");
    expect(e.message).not.toContain("12345678901");
    expect(warned).not.toContain("12345678901");
    expect(warned).toContain("refusal=missing_document");
  });

  it("revives an exhausted markerless createCustomer authentication failure", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'abandoned', 12, now(),
              'createCustomer: failed to authenticate business credentials (401)', now(), now());
      INSERT INTO users (id,kyc_tier,bvn_verified,identity_status)
      VALUES ('other-recovery-user',2,true,'VERIFIED');
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('other-recovery-user', 'swerv', 2, 'abandoned', 12, now(),
              'createCustomer: unauthorized (401)', now(), now());
    `);

    const e = await kycSync.cardEligibilityFor(USER, "USD");
    const [row] = await rows(
      `SELECT status,attempts,last_error,operation FROM card_kyc_sync WHERE tier=2 AND user_id='${USER}'`,
    );

    expect(e).toMatchObject({ code: "ISSUER_CUSTOMER_MISSING", retryable: true });
    expect(row).toMatchObject({
      status: "pending",
      attempts: 0,
      last_error: null,
      operation: "revived_create_customer_auth",
    });
    expect((await rows("SELECT status FROM card_kyc_sync WHERE user_id='other-recovery-user'"))[0].status)
      .toBe("abandoned");
    expect(issuer.verifyAuthentication).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an ambiguous timeout", "createCustomer: POST /customers timed out — outcome unknown", "ambiguous_timeout"],
    ["a provider outage", "createCustomer: POST /customers returned 503", "provider_unavailable"],
    ["an identity collision", "createCustomer: customer already exists (409)", "identity_collision"],
    ["a validation refusal", "createCustomer: validation failed (422)", "validation"],
    ["mixed authentication and timeout", "createCustomer: authentication request timed out — outcome unknown", "ambiguous_timeout"],
    ["mixed invalid credentials and 5xx", "createCustomer: invalid credentials returned HTTP 503", "provider_unavailable"],
    ["mixed unauthorized and collision", "createCustomer: unauthorized, customer already exists (409)", "identity_collision"],
    ["mixed credential and validation", "createCustomer: credential validation failed (422)", "validation"],
  ])("does not revive %s", async (_label, lastError, expectedCategory) => {
    await seedUser();
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'abandoned', 12, now(), '${lastError}', now(), now());
    `);

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(e.code).toBe("ISSUER_KYC_ACTION_REQUIRED");
    expect((await rows("SELECT status FROM card_kyc_sync WHERE tier=2"))[0].status).toBe("abandoned");
    expect(vi.mocked(console.warn).mock.calls.flat().join(" "))
      .toContain(`refusal=${expectedCategory}`);
  });

  it("does not revive authentication text on a simulated identity", async () => {
    await seedUser({ identity_status: "SIMULATED" });
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'abandoned', 12, now(),
              'createCustomer: unauthorized (401)', now(), now());
    `);

    expect((await kycSync.cardEligibilityFor(USER, "USD")).code)
      .toBe("ISSUER_KYC_ACTION_REQUIRED");
    expect((await rows("SELECT status FROM card_kyc_sync WHERE tier=2"))[0].status).toBe("abandoned");
    expect(issuer.verifyAuthentication).not.toHaveBeenCalled();
  });

  it("does not revive a fenced create even when the error says authentication", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error,
         customer_create_started_at, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'abandoned', 12, now(),
              'createCustomer: unauthorized (401)', now(), now(), now());
    `);

    expect((await kycSync.cardEligibilityFor(USER, "USD")).code)
      .toBe("ISSUER_KYC_ACTION_REQUIRED");
    expect((await rows("SELECT status FROM card_kyc_sync WHERE tier=2"))[0].status).toBe("abandoned");
    expect(issuer.verifyAuthentication).not.toHaveBeenCalled();
  });

  it("keeps the row abandoned when the live authentication probe fails", async () => {
    await seedUser();
    issuer.verifyAuthentication.mockRejectedValueOnce(new Error("authentication unavailable"));
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'abandoned', 12, now(),
              'createCustomer: unauthorized (401)', now(), now());
    `);

    expect((await kycSync.cardEligibilityFor(USER, "USD")).code)
      .toBe("ISSUER_KYC_ACTION_REQUIRED");
    expect((await rows("SELECT status FROM card_kyc_sync WHERE tier=2"))[0].status).toBe("abandoned");
    expect(issuer.verifyAuthentication).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the active adapter has no authentication probe", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'abandoned', 12, now(),
              'createCustomer: unauthorized (401)', now(), now());
    `);
    const saved = issuer.verifyAuthentication;
    (issuer as any).verifyAuthentication = undefined;
    try {
      expect(await kycSync.reviveAbandonedAuthenticationFailures(USER, "swerv")).toBe(0);
      expect((await rows("SELECT status FROM card_kyc_sync WHERE tier=2"))[0].status)
        .toBe("abandoned");
    } finally {
      (issuer as any).verifyAuthentication = saved;
    }
  });

  it("allows only one state transition under concurrent recovery", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'abandoned', 12, now(),
              'createCustomer: unauthorized (401)', now(), now());
    `);

    const results = await Promise.all([
      kycSync.reviveAbandonedAuthenticationFailures(USER, "swerv"),
      kycSync.reviveAbandonedAuthenticationFailures(USER, "swerv"),
    ]);

    expect(results.reduce((sum, value) => sum + value, 0)).toBe(1);
    expect((await rows("SELECT status FROM card_kyc_sync WHERE tier=2"))[0].status).toBe("pending");
  });

  it("does not reset the budget a second time after the one-shot recovery marker", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, operation, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'abandoned', 12, now(),
              'revived_create_customer_auth', 'createCustomer: unauthorized (401)', now(), now());
    `);

    expect((await kycSync.cardEligibilityFor(USER, "USD")).code)
      .toBe("ISSUER_KYC_ACTION_REQUIRED");
    const [row] = await rows("SELECT status,attempts FROM card_kyc_sync WHERE tier=2");
    expect(row).toMatchObject({ status: "abandoned", attempts: 12 });
    expect(issuer.verifyAuthentication).not.toHaveBeenCalled();
  });

  it("preserves failed customer-creation backoff while checking missing customer recovery", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'failed', 3, now() + interval '4 hours', now(), now())
      ON CONFLICT (user_id, provider, tier) DO UPDATE
        SET status = 'failed', attempts = 3, next_attempt_at = now() + interval '4 hours';
    `);

    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.code).toBe("ISSUER_CUSTOMER_MISSING");
    await new Promise((resolve) => setTimeout(resolve, 25));
    const [row] = await rows(
      `SELECT next_attempt_at > now() AS backoff_preserved FROM card_kyc_sync WHERE user_id = '${USER}' AND tier = 2`,
    );
    expect(row.backoff_preserved).toBe(true);
  });

  it("reports PENDING — not rejected — when the issuer has not answered", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, NULL);
    `);
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_KYC_PENDING");
    expect(e.message).not.toMatch(/contact support/i);
  });

  it("reports PENDING when Tier 2 has not yet been delivered", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible)
      VALUES ('${USER}', 'swerv', 'cus_1', 1, true);
    `);
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_KYC_PENDING");
  });

  it("keeps a Tier-1 no verdict pending until full KYC is delivered", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', 'cus_1', 1, false, 'APPROVED');
    `);
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_KYC_PENDING");
  });

  it("keeps APPROVED / ONE transitional state pending after FULL KYC delivery", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers
        (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status, tier)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, false, 'APPROVED', 'ONE');
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at,
         provider_call_started_at, provider_accepted_at, review_after, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'awaiting_verdict', 1, now() + interval '1 minute',
              now(), now(), now() + interval '24 hours', now(), now());
    `);

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(e).toMatchObject({ code: "ISSUER_KYC_PENDING", retryable: true });
    expect(e.code).not.toBe("ISSUER_KYC_ACTION_REQUIRED");
  });

  it.each(["FAILED", "REJECTED", "DECLINED", "BLOCKED", "SUSPENDED", "BLACKLISTED"])(
    "keeps explicit issuer outcome %s terminal",
    async (status) => {
      await seedUser();
      await client.exec(`
        INSERT INTO provider_customers
          (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status, tier)
        VALUES ('${USER}', 'swerv', 'cus_1', 2, false, '${status}', 'ONE');
      `);
      expect(await kycSync.cardEligibilityFor(USER, "USD")).toMatchObject({
        code: "ISSUER_KYC_ACTION_REQUIRED",
        terminal: true,
      });
    },
  );

  it("logs only redacted mapped-customer state for terminal review", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers
        (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status, tier)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, false, 'FAILED', 'ONE');
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', 2, 'needs_review', 1, now(),
              'missing_document: NIN 12345678901 must not be logged', now(), now());
    `);

    expect((await kycSync.cardEligibilityFor(USER, "USD")).code)
      .toBe("ISSUER_KYC_ACTION_REQUIRED");
    const warned = vi.mocked(console.warn).mock.calls.flat().join(" ");
    expect(warned).toContain("providerStatus=FAILED");
    expect(warned).toContain("providerTier=ONE");
    expect(warned).toContain("refusal=missing_document");
    expect(warned).not.toContain("12345678901");
  });

  it("reports REJECTED when the issuer reached a verdict and it was no", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, false, 'REJECTED');
    `);
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_KYC_ACTION_REQUIRED");
    expect(e.message).toMatch(/support/i);
  });

  it.each([
    ["PENDING", "PENDING"],
    ["an empty status", ""],
    ["no status at all", null],
  ])(
    "does NOT report REJECTED for card_eligible=false with %s",
    async (_label, status) => {
      await seedUser();
      const statusSql = status === null ? "NULL" : `'${status}'`;
      await client.exec(`
        INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
        VALUES ('${USER}', 'swerv', 'cus_1', 2, false, ${statusSql});
      `);
      const e = await kycSync.cardEligibilityFor(USER, "USD");
      expect(e.eligible).toBe(false);
      expect(e.code).toBe("ISSUER_KYC_PENDING");
      expect(e.message).not.toMatch(/contact support/i);
    },
  );

  it("no longer lets the adapter report a fresh customer as refused", async () => {
    const adapter = readFileSync(
      join(__dirname, "..", "..", "payment", "adapters", "SwervAdapter.ts"),
      "utf8",
    );
    expect(adapter).toContain("cardEligible: undefined");
    expect(adapter).not.toMatch(/cardEligible:\s*false/);
  });

  it("is eligible for USD with Tier 2 delivered and Swerv tier TWO approved", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, tier)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, true, 'TWO');
    `);
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(true);
    expect(e.code).toBe("ELIGIBLE");
  });

  it("is eligible for NGN on Swerv tier ONE, but not for USD", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, tier)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, true, 'ONE');
    `);
    expect((await kycSync.cardEligibilityFor(USER, "NGN")).code).toBe("ELIGIBLE");
    const usd = await kycSync.cardEligibilityFor(USER, "USD");
    expect(usd.eligible).toBe(false);
    expect(usd.code).toBe("ISSUER_USD_DOCUMENTS_REQUIRED");
    expect(usd.message).toMatch(/passport photograph/);
  });

  it("refuses when the issuer is unconfigured", async () => {
    issuer.configured = false;
    await seedUser();
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_NOT_CONFIGURED");
  });

  it("applies the issuer's requirements to NGN cards too, now that NGN has an issuer", async () => {
    await seedUser({ postal_code: null });
    const e = await kycSync.cardEligibilityFor(USER, "NGN");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
  });

  it("still reports NGN as eligible once the details are there", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', 'cus_ngn', 2, true, 'APPROVED');
    `);
    const e = await kycSync.cardEligibilityFor(USER, "NGN");
    expect(e.eligible).toBe(true);
  });

  it("names the currency the customer actually chose", async () => {
    await seedUser({ postal_code: null });
    const ngn = await kycSync.cardEligibilityFor(USER, "NGN");
    expect(ngn.message).toContain("NGN");
    expect(ngn.message).not.toContain("USD");

    const usd = await kycSync.cardEligibilityFor(USER, "USD");
    expect(usd.message).toContain("USD");
  });

  it("never leaks the issuer's own wording to the customer", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, false, 'BVN 22222222222 did not match');
    `);
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.message).not.toContain("22222222222");
  });
});

describe("re-reading a verdict that cannot be right", () => {
  const CUSTOMER = "cus_1";

  async function seedTierDeliveredButUnknown(): Promise<void> {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', '${CUSTOMER}', 2, NULL, 'APPROVED');
    `);
  }

  it("leaves verdict polling to the durable worker instead of the foreground request", async () => {
    await seedTierDeliveredButUnknown();
    issuer.getCustomer.mockResolvedValue({
      customerId: CUSTOMER,
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      status: "APPROVED",
      cardEligible: true,
      providerTier: "TWO",
    });

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(issuer.getCustomer).not.toHaveBeenCalled();
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_KYC_PENDING");
    expect(e.retryable).toBe(true);
  });

  it("does not mutate the durable verdict from a foreground eligibility read", async () => {
    await seedTierDeliveredButUnknown();
    issuer.getCustomer.mockResolvedValue({
      customerId: CUSTOMER,
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      status: "APPROVED",
      cardEligible: true,
    });

    await kycSync.cardEligibilityFor(USER, "USD");

    const [row] = await rows(`SELECT card_eligible, status FROM provider_customers WHERE user_id = '${USER}';`);
    expect(row.card_eligible).toBeNull();
    expect(row.status).toBe("APPROVED");
    expect(issuer.getCustomer).not.toHaveBeenCalled();
  });

  it("never claims a tier was delivered by a re-read", async () => {
    await seedTierDeliveredButUnknown();
    issuer.getCustomer.mockResolvedValue({
      customerId: CUSTOMER,
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      status: "APPROVED",
      cardEligible: true,
      providerTier: "THREE",
    });

    await kycSync.cardEligibilityFor(USER, "USD");

    const [row] = await rows(`SELECT synced_kyc_tier FROM provider_customers WHERE user_id = '${USER}';`);
    expect(Number(row.synced_kyc_tier)).toBe(2);
  });

  it("does not let a foreground read manufacture a terminal refusal", async () => {
    await seedTierDeliveredButUnknown();
    issuer.getCustomer.mockResolvedValue({
      customerId: CUSTOMER,
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      status: "REJECTED",
      cardEligible: false,
    });

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_KYC_PENDING");
    expect(issuer.getCustomer).not.toHaveBeenCalled();
  });

  it("does NOT read a still-pending answer as a refusal", async () => {
    await seedTierDeliveredButUnknown();
    issuer.getCustomer.mockResolvedValue({
      customerId: CUSTOMER,
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      status: "PENDING",
      cardEligible: false,
    });

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(e.code).toBe("ISSUER_KYC_PENDING");
    expect(e.message).not.toMatch(/contact support/i);
  });

  it("keeps waiting when the issuer still has no answer", async () => {
    await seedTierDeliveredButUnknown();
    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(issuer.getCustomer).not.toHaveBeenCalled();
    expect(e.code).toBe("ISSUER_KYC_PENDING");
  });

  it("does not ask when the tier is genuinely not delivered yet", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible)
      VALUES ('${USER}', 'swerv', '${CUSTOMER}', 1, NULL);
    `);

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(issuer.getCustomer).not.toHaveBeenCalled();
    expect(e.code).toBe("ISSUER_KYC_PENDING");
  });

  it("does not ask when the stored verdict is already yes", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status, tier)
      VALUES ('${USER}', 'swerv', '${CUSTOMER}', 2, true, 'APPROVED', 'TWO');
    `);

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(issuer.getCustomer).not.toHaveBeenCalled();
    expect(e.eligible).toBe(true);
  });

  it("degrades to waiting when the issuer cannot be reached", async () => {
    await seedTierDeliveredButUnknown();
    issuer.getCustomer.mockRejectedValue(new Error("504 Gateway Timeout"));

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(e.code).toBe("ISSUER_KYC_PENDING");
    expect(e.message).not.toMatch(/error|timeout|gateway/i);
  });

  it("degrades to waiting for an issuer with no customer-read concept", async () => {
    await seedTierDeliveredButUnknown();
    const stub = issuer as unknown as Record<string, unknown>;
    const saved = stub.getCustomer;
    stub.getCustomer = undefined;
    try {
      const e = await kycSync.cardEligibilityFor(USER, "USD");
      expect(e.code).toBe("ISSUER_KYC_PENDING");
    } finally {
      stub.getCustomer = saved;
    }
  });

  it("applies worker-owned verdict polling to naira cards too", async () => {
    await seedTierDeliveredButUnknown();
    issuer.getCustomer.mockResolvedValue({
      customerId: CUSTOMER,
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
      status: "APPROVED",
      cardEligible: true,
    });

    const e = await kycSync.cardEligibilityFor(USER, "NGN");

    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_KYC_PENDING");
    expect(issuer.getCustomer).not.toHaveBeenCalled();
  });
});

describe("repairing only the APPROVED / ONE false-positive rollout state", () => {
  async function seedPoisonedRow(over: {
    identityStatus?: string;
    providerStatus?: string;
    providerTier?: string;
    queueStatus?: string;
    lastError?: string;
    operation?: string;
    markers?: boolean;
  } = {}) {
    await seedUser({ identity_status: over.identityStatus ?? "VERIFIED" });
    await client.exec(`
      INSERT INTO provider_customers
        (user_id,provider,provider_customer_id,status,tier,synced_kyc_tier,card_eligible,created_at,updated_at)
      VALUES ('${USER}','swerv','cus_1','${over.providerStatus ?? "APPROVED"}',
              '${over.providerTier ?? "ONE"}',2,false,now(),now());
      INSERT INTO card_kyc_sync
        (user_id,provider,tier,status,attempts,next_attempt_at,last_error,operation,
         provider_call_started_at,provider_accepted_at,review_after,created_at,updated_at)
      VALUES ('${USER}','swerv',2,'${over.queueStatus ?? "needs_review"}',7,
              now()+interval '4 hours','${over.lastError ?? "issuer terminal KYC status: APPROVED"}',
              '${over.operation ?? "submit_kyc_tier_2"}',
              ${over.markers === false ? "NULL,NULL" : "now(),now()"},
              now()+interval '4 hours',now(),now());
    `);
  }

  it("reopens the exact verified APPROVED / ONE false positive for immediate polling", async () => {
    await seedPoisonedRow();

    await client.query(TRANSITIONAL_APPROVED_KYC_REPAIR_SQL, ["swerv"]);

    const [row] = await rows("SELECT status,attempts,next_attempt_at<=now() AS due,last_error FROM card_kyc_sync");
    expect(row).toMatchObject({ status: "awaiting_verdict", attempts: 0, due: true });
    expect(row.last_error).toContain("reopened transitional");
  });

  it.each([
    ["a simulated identity", { identityStatus: "SIMULATED" }],
    ["an explicit issuer failure", { providerStatus: "FAILED" }],
    ["a full provider tier", { providerTier: "FULL" }],
    ["an unrelated operator review", { lastError: "operator review required" }],
    ["a missing-document refusal", { lastError: "missing_document: verified document unavailable" }],
    ["an identity collision", { lastError: "BVN has been used by another customer" }],
    ["an ambiguous customer create", { lastError: "create_customer outcome is uncertain" }],
  ])("does not reopen %s", async (_label, overrides) => {
    await seedPoisonedRow(overrides);
    await client.query(TRANSITIONAL_APPROVED_KYC_REPAIR_SQL, ["swerv"]);
    expect((await rows("SELECT status FROM card_kyc_sync"))[0].status).toBe("needs_review");
  });

  it("repairs a markerless pre-durable synced row into poll-only recovery, idempotently", async () => {
    await seedPoisonedRow({
      queueStatus: "synced",
      operation: "submit_kyc_tier_2",
      markers: false,
    });
    const submitOnly = vi.fn().mockResolvedValue(undefined);
    (issuer as any).submitCustomerKycOnly = submitOnly;

    await client.query(TRANSITIONAL_APPROVED_KYC_REPAIR_SQL, ["swerv"]);
    const [first] = await rows(
      "SELECT status,provider_call_started_at,provider_accepted_at,review_after FROM card_kyc_sync",
    );
    expect(first.status).toBe("awaiting_verdict");
    expect(first.provider_call_started_at).toBeTruthy();
    expect(first.provider_accepted_at).toBeTruthy();

    await client.query(TRANSITIONAL_APPROVED_KYC_REPAIR_SQL, ["swerv"]);
    const [second] = await rows("SELECT review_after FROM card_kyc_sync");
    expect(String(second.review_after)).toBe(String(first.review_after));

    issuer.getCustomer.mockResolvedValueOnce({
      customerId: "cus_1", status: "APPROVED", providerTier: "ONE", cardEligible: false,
    });
    await kycSync.drainCardKycSync();
    expect(submitOnly).not.toHaveBeenCalled();
    expect(issuer.getCustomer).toHaveBeenCalledTimes(1);
    expect((await rows("SELECT status FROM card_kyc_sync"))[0].status).toBe("awaiting_verdict");

    await resetDb();
    await seedPoisonedRow({ queueStatus: "synced", operation: "operator_override", markers: false });
    await client.query(TRANSITIONAL_APPROVED_KYC_REPAIR_SQL, ["swerv"]);
    expect((await rows("SELECT status FROM card_kyc_sync"))[0].status).toBe("synced");
  });
});

describe("details only the customer can supply", () => {
  it("names a missing postcode instead of blaming the issuer", async () => {
    await seedUser({ postal_code: null });
    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(e.eligible).toBe(false);
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
    expect(e.missingDetails).toEqual(["postalCode"]);
    expect(e.message).toMatch(/postcode/i);
    expect(e.message).not.toMatch(/processed|being reviewed|check back/i);
    expect(e.message).not.toMatch(/contact support/i);
  });

  it("is checked BEFORE the issuer record, so it is not masked by a pending sync", async () => {
    await seedUser({ postal_code: null });
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
    expect(e.code).not.toBe("ISSUER_CUSTOMER_MISSING");
  });

  it("still puts the KYC tier first, because that gate has its own flow", async () => {
    await seedUser({ kyc_tier: 1, postal_code: null });
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.code).toBe("KYC_TIER_REQUIRED");
  });

  it("uses the local government area when the optional city was left blank", async () => {
    await seedUser({ city: null });
    expect(await kycSync.missingCardDetails(USER)).not.toContain("city");
  });

  it("reports city only when there is no city and no local government area", async () => {
    await seedUser({ city: null, lga: null });
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
    expect(e.missingDetails).toContain("city");
  });

  it("says nothing when the profile is complete", async () => {
    await seedUser();
    expect(await kycSync.missingCardDetails(USER)).toEqual([]);
  });

  it("gates NGN on the postcode too, because the naira card is issued by Swerv", async () => {
    await seedUser({ postal_code: null });
    const e = await kycSync.cardEligibilityFor(USER, "NGN");
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
    expect(e.missingDetails).toContain("postalCode");
  });
});

describe("an identity claimed by another customer at the issuer", () => {
  const source = readFileSync(join(__dirname, "..", "kycSync.ts"), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("is recognised from the provider's wording", () => {
    expect(code).toMatch(/has been used by another customer/i);
  });

  it("stops rather than retrying, because retrying cannot free a BVN", () => {
    const branch = code.slice(
      code.indexOf("has been used by another customer"),
      code.indexOf("has been used by another customer") + 400,
    );
    expect(branch).toMatch(/kind:\s*"skipped"/);
  });

  it("says an operator has to act, since the customer cannot fix it", () => {
    expect(code).toMatch(/operator must free or merge/i);
  });

  it("stays narrow, so an unrelated provider error still retries", () => {
    expect(code).toMatch(/return \{ kind: "failed", detail: message \};/);
  });
});


describe("durable FULL KYC verdict processing", () => {
  it("submits FULL once, persists awaiting_verdict, then only polls", async () => {
    await seedUser();
    await client.exec(`INSERT INTO provider_customers
      (user_id,provider,provider_customer_id,status,synced_kyc_tier,created_at,updated_at)
      VALUES ('${USER}','swerv','cus_1','PENDING',1,now(),now())`);
    const submitOnly = vi.fn().mockResolvedValue(undefined);
    (issuer as any).submitCustomerKycOnly = submitOnly;
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });

    await kycSync.drainCardKycSync();
    let [row] = await rows("SELECT status,provider_call_started_at,provider_accepted_at FROM card_kyc_sync WHERE tier=2");
    expect(row.status).toBe("awaiting_verdict");
    expect(row.provider_call_started_at).toBeTruthy();
    expect(row.provider_accepted_at).toBeTruthy();
    expect(submitOnly).toHaveBeenCalledTimes(1);

    issuer.getCustomer.mockResolvedValueOnce({
      customerId: "cus_1", status: "APPROVED", providerTier: "FULL", cardEligible: true,
    });
    await client.exec("UPDATE card_kyc_sync SET next_attempt_at=now() WHERE tier=2");
    await kycSync.drainCardKycSync();
    [row] = await rows("SELECT status,provider_call_started_at,provider_accepted_at FROM card_kyc_sync WHERE tier=2");
    expect(row.status).toBe("synced");
    expect(submitOnly).toHaveBeenCalledTimes(1);
    expect(issuer.getCustomer).toHaveBeenCalledTimes(1);
  });

  it("keeps polling APPROVED / ONE after FULL submission and later settles FULL without resubmitting", async () => {
    await seedUser();
    await client.exec(`INSERT INTO provider_customers
      (user_id,provider,provider_customer_id,status,tier,synced_kyc_tier,card_eligible,created_at,updated_at)
      VALUES ('${USER}','swerv','cus_1','APPROVED','ONE',1,false,now(),now())`);
    const submitOnly = vi.fn().mockResolvedValue(undefined);
    (issuer as any).submitCustomerKycOnly = submitOnly;
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });

    await kycSync.drainCardKycSync();
    issuer.getCustomer.mockResolvedValueOnce({
      customerId: "cus_1", status: "APPROVED", providerTier: "ONE", cardEligible: false,
    });
    await client.exec("UPDATE card_kyc_sync SET next_attempt_at=now() WHERE tier=2");
    await kycSync.drainCardKycSync();
    let [row] = await rows("SELECT status,attempts FROM card_kyc_sync WHERE tier=2");
    expect(row.status).toBe("awaiting_verdict");
    expect(submitOnly).toHaveBeenCalledTimes(1);

    issuer.getCustomer.mockResolvedValueOnce({
      customerId: "cus_1", status: "APPROVED", providerTier: "FULL", cardEligible: true,
    });
    await client.exec("UPDATE card_kyc_sync SET next_attempt_at=now() WHERE tier=2");
    await kycSync.drainCardKycSync();
    [row] = await rows("SELECT status,attempts FROM card_kyc_sync WHERE tier=2");
    expect(row.status).toBe("synced");
    expect(submitOnly).toHaveBeenCalledTimes(1);
    expect(issuer.getCustomer).toHaveBeenCalledTimes(2);
  });

  it("does not blindly resubmit after a pre-acceptance crash and bounds ambiguous polling", async () => {
    await seedUser();
    await client.exec(`INSERT INTO provider_customers
      (user_id,provider,provider_customer_id,status,synced_kyc_tier,created_at,updated_at)
      VALUES ('${USER}','swerv','cus_1','PENDING',1,now(),now())`);
    const submitOnly = vi.fn().mockRejectedValueOnce(new Error("connection lost after send"));
    (issuer as any).submitCustomerKycOnly = submitOnly;
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });

    await kycSync.drainCardKycSync();
    let [row] = await rows("SELECT status,provider_call_started_at,provider_accepted_at FROM card_kyc_sync WHERE tier=2");
    expect(row.provider_call_started_at).toBeTruthy();
    expect(row.provider_accepted_at).toBeNull();

    issuer.getCustomer.mockResolvedValue({ customerId: "cus_1", status: "PENDING", cardEligible: null });
    await client.exec("UPDATE card_kyc_sync SET status='awaiting_verdict',attempts=12,next_attempt_at=now() WHERE tier=2");
    await kycSync.drainCardKycSync();
    [row] = await rows("SELECT status,provider_call_started_at,provider_accepted_at FROM card_kyc_sync WHERE tier=2");
    expect(row.status).toBe("needs_review");
    expect(submitOnly).toHaveBeenCalledTimes(1);
    expect(issuer.getCustomer).not.toHaveBeenCalled();
  });

  it("does not resubmit createCustomer after a post-provider, pre-mapping crash", async () => {
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });
    issuer.createCustomer.mockImplementationOnce(async () => {
      await client.exec("DROP TABLE provider_customers");
      return { customerId: "cus_crash", status: "PENDING", cardEligible: false };
    });

    await kycSync.drainCardKycSync();
    let [row] = await rows("SELECT status,customer_create_started_at,customer_create_accepted_at FROM card_kyc_sync");
    expect(row.customer_create_started_at).toBeTruthy();
    expect(row.customer_create_accepted_at).toBeNull();

    await client.exec(`
      CREATE TABLE provider_customers (
        id serial PRIMARY KEY,user_id varchar NOT NULL,provider text NOT NULL,provider_customer_id text NOT NULL,
        status text,tier text,synced_kyc_tier integer,card_eligible boolean,last_synced_at timestamp,
        created_at timestamp NOT NULL DEFAULT now(),updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX provider_customers_user_provider_idx ON provider_customers (user_id, provider);
      UPDATE card_kyc_sync SET status='processing',claim_token=gen_random_uuid(),lease_expires_at=now()-interval '1 second',next_attempt_at=now();
    `);
    await kycSync.drainCardKycSync();
    [row] = await rows("SELECT status,last_error,claim_token FROM card_kyc_sync");
    expect(row.status).toBe("needs_review");
    expect(row.last_error).toContain("local mapping is absent");
    expect(row.claim_token).toBeNull();
    expect(issuer.createCustomer).toHaveBeenCalledTimes(1);
  });

  it("claims concurrent drains once and recovers an expired processing lease", async () => {
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });
    await Promise.all([kycSync.drainCardKycSync(), kycSync.drainCardKycSync()]);
    expect(issuer.createCustomer).toHaveBeenCalledTimes(1);

    await client.exec(`UPDATE card_kyc_sync SET status='processing', claim_token=gen_random_uuid(), lease_expires_at=now()-interval '1 second', next_attempt_at=now()`);
    await kycSync.drainCardKycSync();
    const [recovered] = await rows("SELECT status,claim_token FROM card_kyc_sync");
    expect(recovered.status).not.toBe("processing");
    expect(recovered.claim_token).toBeNull();
  });

  it("lets an authenticated webhook verdict fast-path the awaiting row", async () => {
    await seedUser();
    await client.exec(`INSERT INTO card_kyc_sync(user_id,provider,tier,status,attempts,next_attempt_at,provider_call_started_at,provider_accepted_at,review_after,created_at,updated_at)
      VALUES ('${USER}','swerv',2,'awaiting_verdict',1,now()+interval '1 hour',now(),now(),now()+interval '24 hours',now(),now())`);
    await kycSync.settleCardKycVerdict({ userId: USER, provider: "swerv", cardEligible: true, status: "APPROVED" });
    const [row] = await rows("SELECT status,synced_at FROM card_kyc_sync WHERE tier=2");
    expect(row.status).toBe("synced");
    expect(row.synced_at).toBeTruthy();
  });

  it("projects retry timing and a terminal action-required verdict from durable state", async () => {
    await seedUser();
    await client.exec(`INSERT INTO provider_customers
      (user_id,provider,provider_customer_id,status,synced_kyc_tier,card_eligible,created_at,updated_at)
      VALUES ('${USER}','swerv','cus_1','PENDING',2,NULL,now(),now());
      INSERT INTO card_kyc_sync(user_id,provider,tier,status,attempts,next_attempt_at,provider_call_started_at,provider_accepted_at,review_after,created_at,updated_at)
      VALUES ('${USER}','swerv',2,'awaiting_verdict',1,now()+interval '1 minute',now(),now(),now()+interval '24 hours',now(),now())`);
    const pending = await kycSync.cardEligibilityFor(USER);
    expect(pending).toMatchObject({ code: "ISSUER_KYC_PENDING", retryable: true });
    expect(pending.retryAfterMs).toBeGreaterThan(0);
    expect(issuer.getCustomer).not.toHaveBeenCalled();

    await client.exec("UPDATE card_kyc_sync SET status='needs_review' WHERE tier=2");
    const terminal = await kycSync.cardEligibilityFor(USER);
    expect(terminal).toMatchObject({ code: "ISSUER_KYC_ACTION_REQUIRED", retryable: false, terminal: true });
  });
});


describe("definitive provider identity-collision adoption", () => {
  const adoptedCustomer = {
    customerId: "cus_existing",
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    status: "PENDING" as const,
    cardEligible: undefined,
    providerTier: "ONE",
  };

  async function seedCollision(tier = 2, status = "skipped") {
    await client.exec(`
      INSERT INTO card_kyc_sync
        (user_id, provider, tier, status, attempts, next_attempt_at, last_error, created_at, updated_at)
      VALUES ('${USER}', 'swerv', ${tier}, '${status}', 7, now(),
              'createCustomer: identity has been used by another customer (409)', now(), now());
    `);
  }

  it("adopts only an exact adapter match, persists the mapping, and requeues collision rows", async () => {
    await seedUser();
    await seedCollision(1);
    await seedCollision(2);
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(adoptedCustomer);

    const eligibility = await kycSync.cardEligibilityFor(USER, "USD");

    expect(eligibility).toMatchObject({ code: "ISSUER_KYC_PENDING", retryable: true });
    expect(issuer.findCustomerByExactMatch).toHaveBeenCalledWith({
      firstName: "Jane", lastName: "Doe", email: "jane@example.com", phone: "08012345678",
    });
    expect((await rows("SELECT provider_customer_id FROM provider_customers"))[0].provider_customer_id)
      .toBe("cus_existing");
    expect(await rows(
      "SELECT status,attempts,operation,last_error FROM card_kyc_sync ORDER BY tier",
    )).toEqual([
      expect.objectContaining({ status: "pending", attempts: 0, operation: "adopted_existing_provider_customer", last_error: null }),
      expect.objectContaining({ status: "pending", attempts: 0, operation: "adopted_existing_provider_customer", last_error: null }),
    ]);
  });

  it("adopts collision rows from the worker without an eligibility request", async () => {
    await seedUser();
    await seedCollision(2, "abandoned");
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(adoptedCustomer);

    const outcome = await kycSync.drainProviderCustomerCollisionReconciliations();

    expect(outcome).toEqual({ considered: 1, adopted: 1 });
    expect((await rows("SELECT provider_customer_id FROM provider_customers"))[0].provider_customer_id)
      .toBe("cus_existing");
    expect((await rows("SELECT status,operation FROM card_kyc_sync WHERE tier=2"))[0])
      .toMatchObject({ status: "pending", operation: "adopted_existing_provider_customer" });
  });

  it("selects definitive duplicate rows without letting ambiguous 409 rows consume the batch", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO users (id,kyc_tier,bvn_verified,identity_status)
      VALUES ('ambiguous-collision-user',2,true,'VERIFIED');
      INSERT INTO card_kyc_sync
        (user_id,provider,tier,status,attempts,next_attempt_at,last_error,created_at,updated_at)
      VALUES ('ambiguous-collision-user','swerv',2,'abandoned',7,now(),
              'createCustomer: timed out after provider returned 409',now(),now());
    `);
    await seedCollision(2, "abandoned");
    await client.exec(`UPDATE card_kyc_sync SET last_error='createCustomer: duplicate identity (409)' WHERE user_id='${USER}'`);
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(adoptedCustomer);

    const outcome = await kycSync.drainProviderCustomerCollisionReconciliations();

    expect(outcome).toEqual({ considered: 1, adopted: 1 });
    expect(issuer.findCustomerByExactMatch).toHaveBeenCalledTimes(1);
    expect((await rows("SELECT status FROM card_kyc_sync WHERE user_id='ambiguous-collision-user'"))[0].status)
      .toBe("abandoned");
  });

  it("treats an explicit provider duplicate reported as validation/422 as adoptable", async () => {
    await seedUser();
    await seedCollision(2, "abandoned");
    await client.exec(`UPDATE card_kyc_sync SET last_error='createCustomer: validation error — identity already exists (422)' WHERE user_id='${USER}'`);
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(adoptedCustomer);

    const outcome = await kycSync.drainProviderCustomerCollisionReconciliations();

    expect(outcome).toEqual({ considered: 1, adopted: 1 });
    expect((await rows("SELECT provider_customer_id FROM provider_customers"))[0].provider_customer_id)
      .toBe("cus_existing");
  });

  it.each([
    ["generic duplicate validation", "createCustomer: validation failed: duplicate postal code (422)"],
    ["identity duplicate with 400", "createCustomer: identity already exists (400)"],
    ["identity duplicate with 429", "createCustomer: identity already exists (429)"],
    ["identity duplicate with 5xx", "createCustomer: identity already exists (503)"],
  ])("does not adopt %s", async (_label, lastError) => {
    await seedUser();
    await seedCollision(2, "abandoned");
    await client.exec(`UPDATE card_kyc_sync SET last_error='${lastError}' WHERE user_id='${USER}'`);
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(adoptedCustomer);

    const outcome = await kycSync.drainProviderCustomerCollisionReconciliations();

    expect(outcome).toEqual({ considered: 0, adopted: 0 });
    expect(issuer.findCustomerByExactMatch).not.toHaveBeenCalled();
    expect(await rows("SELECT * FROM provider_customers")).toHaveLength(0);
  });

  it.each([
    ["a simulated identity", { identity_status: "SIMULATED" }],
    ["a missing local email", { email: null }],
  ])("refuses %s without changing the durable collision", async (_label, patch) => {
    await seedUser(patch);
    await seedCollision();
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(adoptedCustomer);

    await kycSync.cardEligibilityFor(USER, "USD");

    expect(issuer.findCustomerByExactMatch).not.toHaveBeenCalled();
    expect((await rows("SELECT status,attempts FROM card_kyc_sync WHERE tier=2"))[0])
      .toMatchObject({ status: "skipped", attempts: 7 });
    expect(await rows("SELECT * FROM provider_customers")).toHaveLength(0);
  });

  it("refuses an ambiguous/mismatched adapter result without changing collision work", async () => {
    await seedUser();
    await seedCollision();
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(null);

    await kycSync.cardEligibilityFor(USER, "USD");

    expect((await rows("SELECT status FROM card_kyc_sync WHERE tier=2"))[0].status).toBe("skipped");
    expect(await rows("SELECT * FROM provider_customers")).toHaveLength(0);
  });

  it("refuses an unsupported adapter without changing collision work", async () => {
    await seedUser();
    await seedCollision();
    const saved = (issuer as any).findCustomerByExactMatch;
    (issuer as any).findCustomerByExactMatch = undefined;
    try {
      await kycSync.cardEligibilityFor(USER, "USD");
      expect((await rows("SELECT status FROM card_kyc_sync WHERE tier=2"))[0].status).toBe("skipped");
      expect(await rows("SELECT * FROM provider_customers")).toHaveLength(0);
    } finally {
      (issuer as any).findCustomerByExactMatch = saved;
    }
  });

  it("refuses a provider customer already mapped to another local account", async () => {
    await seedUser();
    await seedCollision();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id)
      VALUES ('other-user', 'swerv', 'cus_existing');
    `);
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(adoptedCustomer);

    await kycSync.cardEligibilityFor(USER, "USD");

    expect((await rows("SELECT status FROM card_kyc_sync WHERE user_id='user-1' AND tier=2"))[0].status)
      .toBe("skipped");
    expect(await rows("SELECT * FROM provider_customers WHERE user_id='user-1'")).toHaveLength(0);
  });

  it("adopts immediately after a definitive create collision without a second create, then queues FULL KYC", async () => {
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });
    issuer.createCustomer.mockRejectedValueOnce(new Error("identity already exists (409)"));
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(adoptedCustomer);

    const first = await kycSync.drainCardKycSync();

    expect(first.advanced).toBe(1);
    expect(issuer.createCustomer).toHaveBeenCalledTimes(1);
    expect((await rows("SELECT status,operation,customer_create_accepted_at FROM card_kyc_sync WHERE tier=2"))[0])
      .toMatchObject({ status: "pending", operation: "adopted_existing_provider_customer" });
    expect((await rows("SELECT customer_create_accepted_at FROM card_kyc_sync WHERE tier=2"))[0]
      .customer_create_accepted_at).toBeTruthy();

    await kycSync.drainCardKycSync();
    expect(issuer.createCustomer).toHaveBeenCalledTimes(1);
    expect(issuer.submitCustomerKyc).toHaveBeenCalledTimes(1);
  });

  it("does not treat a generic 409 as an identity collision", async () => {
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });
    issuer.createCustomer.mockRejectedValueOnce(new Error("customer already exists (409)"));
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(adoptedCustomer);

    const stats = await kycSync.drainCardKycSync();

    expect(stats.retried).toBe(1);
    expect(issuer.findCustomerByExactMatch).not.toHaveBeenCalled();
    expect((await rows("SELECT status FROM card_kyc_sync WHERE tier=2"))[0].status).toBe("failed");
  });

  it("keeps a regular collision skipped when no exact match exists", async () => {
    await seedUser();
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 1 });
    issuer.createCustomer.mockRejectedValueOnce(new Error("identity has been used by another customer"));
    issuer.findCustomerByExactMatch.mockResolvedValueOnce(null);

    const stats = await kycSync.drainCardKycSync();

    expect(stats.skipped).toBe(1);
    expect((await rows("SELECT status,last_error FROM card_kyc_sync WHERE tier=1"))[0])
      .toMatchObject({ status: "skipped" });
    expect((await rows("SELECT last_error FROM card_kyc_sync WHERE tier=1"))[0].last_error)
      .toContain("identity_collision");
  });
});
