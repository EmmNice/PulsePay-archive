/**
 * Proactive KYC synchronisation to the card issuer.
 *
 * ## What must be true
 *
 * The whole point is that a customer is already verified at the issuer before they ask
 * for a card. Three properties make that safe rather than merely convenient, and they
 * are what these tests pin:
 *
 * 1. **Nothing unverified is ever presented as verified.** The sharpest case is a
 *    sandbox `SIMULATED` identity: that customer has `kycTier = 1` and a BVN nobody
 *    checked. Forwarding it would tell the issuer we had verified an identity we had
 *    not. It must be refused, and refused *distinguishably* — not as a provider fault.
 * 2. **A tier approval can never be broken by the card provider.** Enqueue is called
 *    from inside the request and webhook paths that grant tiers, so it cannot throw.
 * 3. **At most one sync per tier**, however many times approval is observed — the 9PSB
 *    webhook and the hourly reconciler share a funnel, and redelivery re-runs it.
 *
 * Runs against real Postgres (PGlite) because the idempotency guarantee IS the
 * `UNIQUE (user_id, provider, tier)` index; asserting it against a fake would be
 * testing the fake.
 */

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

/** Real AES is exercised in kyc's own tests; this proves only that decryption ran. */
const fakeCrypto = {
  decryptPii: (ciphertext: string) => {
    if (ciphertext === "CORRUPT") throw new Error("bad decrypt");
    return ciphertext.replace(/^enc:/, "");
  },
  encryptPii: (plain: string) => `enc:${plain}`,
  /*
   * Must agree with the fake `encryptPii` above rather than with the real AES format,
   * or `resolveDateOfBirth` would read "enc:1994-04-12" as legacy plaintext and hand
   * the issuer the literal string "enc:1994-04-12".
   */
  looksLikePiiCiphertext: (value: string) => value.startsWith("enc:") || value === "CORRUPT",
  assertKycEncryptionConfigured: () => {},
};

vi.mock("../../kyc", () => fakeCrypto);
/*
 * `piiCrypto` is mocked as well as `kyc`, because the AES primitives live in the former
 * and `kyc` merely re-exports them — so `userDateOfBirth`, which the profile builder uses
 * to read the encrypted date of birth, does not go through the `kyc` specifier at all.
 */
vi.mock("../../piiCrypto", () => fakeCrypto);

/** The issuer, stubbed at the seam `cards/issuer.ts` exposes. */
const issuer = {
  configured: true,
  createCustomer: vi.fn(),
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
      allawee_customer_id varchar,
      allawee_status varchar,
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

/** A fully Tier-2-verified customer, as PulsePay would have recorded one. */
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
    // Encrypted, with the plaintext column null: the shape every row has after the
    // date-of-birth encryption migration has run.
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
    /*
     * The postcode, which the default row now needs.
     *
     * `cardEligibilityFor` checks customer-supplied gaps BEFORE the issuer record, because a missing
     * postcode is the one blocker on the card screen that waiting cannot fix. Without this every
     * eligibility test would stop at CARD_DETAILS_REQUIRED and never reach the branch it was written
     * to exercise. Individual tests null it to exercise that gate itself.
     */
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
  issuer.configured = true;
  issuer.createCustomer.mockResolvedValue({
    customerId: "cus_1",
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    status: "PENDING",
    cardEligible: false,
  });
  issuer.submitCustomerKyc.mockResolvedValue({
    customerId: "cus_1",
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    status: "APPROVED",
    cardEligible: true,
    providerTier: "2",
  });
  /*
   * The issuer's default answer to a re-read: it holds the customer and has not said anything about
   * cards yet. Stubbed here rather than per-test because `cardEligibilityFor` re-reads the customer
   * whenever the stored verdict contradicts itself — a test that left this unstubbed would silently
   * exercise the "issuer could not be reached" path while appearing to test the pending one.
   */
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

// ── Never present unverified data as verified ────────────────────────────────

describe("the verified-data rule", () => {
  it("refuses a SIMULATED identity, distinguishably from a provider fault", async () => {
    // A sandbox grant: kycTier is 1 but nobody checked the BVN. Sending it would tell
    // the issuer we had verified an identity we had not.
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
    // The row may have been queued by a path that was later rolled back, or the user
    // may have been downgraded.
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
    // The BVN was verified at Tier 1, so it IS included.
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
    // users.address is documented as derived and not authoritative, and the Tier 3
    // route concatenates city/state into it — so parsing it back would be guesswork.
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
    // A rotated key should not block the whole profile; the issuer's own requirements
    // decide whether what remains is enough.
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
    expect(described).not.toContain("22222222222"); // BVN
    expect(described).not.toContain("12345678901"); // document number
    expect(described).not.toContain("1994-04-12"); // date of birth
    expect(described).toContain("hasBvn");
    expect(described).toContain("hasDocument");
  });
});

// ── Enqueue ─────────────────────────────────────────────────────────────────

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
    // The 9PSB webhook and the hourly reconciler share a funnel, and a redelivered
    // webhook re-runs it.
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
    // Better than dropping it: "why is this customer not at the provider" gets an
    // answer other than silence.
    issuer.configured = false;
    await kycSync.enqueueCardKycSync({ userId: USER, tier: 2 });
    const queued = await rows("SELECT * FROM card_kyc_sync");
    expect(queued[0].status).toBe("skipped");
  });

  it("NEVER throws, so a KYC approval cannot be broken by the card provider", async () => {
    // The contract that makes it safe to call from inside a tier-approval path.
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

// ── Drain ───────────────────────────────────────────────────────────────────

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
    // Pushed into the future, not retried immediately.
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
    // Nothing the provider does will make an unverified identity verified.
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

// ── Eligibility ─────────────────────────────────────────────────────────────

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
  });

  it("reports PENDING — not rejected — when the issuer has not answered", async () => {
    // The distinction matters: one message tells a customer to wait, the other tells
    // them something is wrong with their documents.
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

  it("reports REJECTED when the issuer reached a verdict and it was no", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, false, 'REJECTED');
    `);
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_KYC_REJECTED");
    expect(e.message).toMatch(/support/i);
  });

  it.each([
    ["PENDING", "PENDING"],
    ["an empty status", ""],
    ["no status at all", null],
  ])(
    "does NOT report REJECTED for card_eligible=false with %s",
    async (_label, status) => {
      /*
       * The case that sent a real customer to a dead end.
       *
       * `SwervAdapter.createCustomer` used to return `cardEligible: false` for a customer it had
       * only just created, before any KYC had been submitted — reasoning about eligibility *now*
       * rather than about what the column means. The schema is explicit that null means "not yet
       * known"; `false` is supposed to mean the issuer looked and said no.
       *
       * So a brand-new customer opening the card screen was told "Your card verification could not
       * be completed. Please contact support" — a terminal message, for somebody who had done
       * nothing wrong and needed only to wait or add one field. There is no way out of it by doing
       * anything correctly.
       *
       * The adapter is fixed, but rows it already wrote still hold `false`, and a stored value is
       * not something a customer can be asked to fix. So a refusal now requires the issuer to have
       * actually reached a verdict: `PENDING`, empty and null all mean it has not.
       */
      await seedUser();
      const statusSql = status === null ? "NULL" : `'${status}'`;
      await client.exec(`
        INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
        VALUES ('${USER}', 'swerv', 'cus_1', 2, false, ${statusSql});
      `);
      const e = await kycSync.cardEligibilityFor(USER, "USD");
      expect(e.eligible).toBe(false);
      expect(e.code).toBe("ISSUER_KYC_PENDING");
      // And it must not tell them to email support about a state that resolves itself.
      expect(e.message).not.toMatch(/contact support/i);
    },
  );

  it("no longer lets the adapter report a fresh customer as refused", async () => {
    /*
     * The source of the stored `false`. Asserted at the adapter so the two halves of this fix stay
     * together — the eligibility guard above protects existing rows, this stops new ones.
     */
    const adapter = readFileSync(
      join(__dirname, "..", "..", "payment", "adapters", "SwervAdapter.ts"),
      "utf8",
    );
    expect(adapter).toContain("cardEligible: undefined");
    expect(adapter).not.toMatch(/cardEligible:\s*false/);
  });

  it("is eligible with Tier 2 delivered and the issuer's approval", async () => {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, true);
    `);
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(true);
    expect(e.code).toBe("ELIGIBLE");
  });

  it("refuses when the issuer is unconfigured", async () => {
    issuer.configured = false;
    await seedUser();
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("ISSUER_NOT_CONFIGURED");
  });

  it("applies the issuer's requirements to NGN cards too, now that NGN has an issuer", async () => {
    /*
     * This asserted the opposite, and the premise it rested on has gone.
     *
     * It read: "Full KYC is Swerv's requirement for the USD programme. Applying it to NGN would be
     * inventing a rule no provider asked for." Correct while naira cards had NO ISSUER — the
     * capability pointed at a retired provider and no naira card could be created at all.
     *
     * Swerv's Verve product became the contracted naira card on 2026-09-07, backed by the SAME
     * Swerv customer record and the same KYC as the dollar card. So the requirement is no longer
     * invented; it is the issuer's, for both currencies.
     *
     * Leaving this as it was is what produced the defect it now guards against: the screen invited
     * the customer to pay ₦2,500, `ensureCardCustomer` then failed on the missing details, and they
     * got "We could not complete that card action. Please try again in a moment" — with nothing
     * naming the cause and no amount of trying again able to fix it.
     */
    await seedUser({ postal_code: null });
    const e = await kycSync.cardEligibilityFor(USER, "NGN");
    expect(e.eligible).toBe(false);
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
  });

  it("still reports NGN as eligible once the details are there", async () => {
    // The gate is the missing detail, not the currency.
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', 'cus_ngn', 2, true, 'APPROVED');
    `);
    const e = await kycSync.cardEligibilityFor(USER, "NGN");
    expect(e.eligible).toBe(true);
  });

  it("names the currency the customer actually chose", async () => {
    /*
     * Every message on this path hardcoded "USD card", so a naira customer was told to complete
     * verification for a dollar card they had not asked for.
     */
    await seedUser({ postal_code: null });
    const ngn = await kycSync.cardEligibilityFor(USER, "NGN");
    expect(ngn.message).toContain("NGN");
    expect(ngn.message).not.toContain("USD");

    const usd = await kycSync.cardEligibilityFor(USER, "USD");
    expect(usd.message).toContain("USD");
  });

  it("never leaks the issuer's own wording to the customer", async () => {
    // A provider rejection message can echo submitted KYC data back.
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', 'cus_1', 2, false, 'BVN 22222222222 did not match');
    `);
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.message).not.toContain("22222222222");
  });
});


/**
 * A stored verdict that contradicts itself.
 * ─────────────────────────────────────────────────────────────────────────────
 * `card_eligible` is written only when a KYC sync SUCCEEDS, and nothing revisits a row once its sync
 * is `synced`. So a verdict computed by older or buggier code is permanent — with no failure anywhere
 * to attract attention, because every call involved succeeded.
 *
 * That is what happened to a real customer. `isCardEligible` matched digits, Swerv reports its tier as
 * the WORD "TWO", so the verdict came out unknown and was stored as null. Fixing the parser did
 * nothing for the customers already affected: their tier was synced, so the sync never ran again, and
 * the card screen went on saying "we're still verifying your details" to somebody Swerv had already
 * APPROVED. Nothing they could do would ever change it.
 *
 * The rule these tests fix: if the record says the required tier WAS delivered and eligibility is
 * still not `true`, the stored answer contradicts itself — the issuer has an opinion — so ask the
 * issuer again rather than repeating our own stale one.
 */
describe("re-reading a verdict that cannot be right", () => {
  const CUSTOMER = "cus_1";

  /** The stored state of the customer this was written for: tier delivered, verdict never recorded. */
  async function seedTierDeliveredButUnknown(): Promise<void> {
    await seedUser();
    await client.exec(`
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', '${CUSTOMER}', 2, NULL, 'APPROVED');
    `);
  }

  it("asks the issuer again, and opens the gate when the answer is yes", async () => {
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

    expect(issuer.getCustomer).toHaveBeenCalledWith(CUSTOMER);
    expect(e.eligible).toBe(true);
    expect(e.code).toBe("ELIGIBLE");
  });

  it("records the answer, so the next read costs nothing", async () => {
    // Otherwise every visit to the card screen re-reads the provider for a verdict already given.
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
    expect(row.card_eligible).toBe(true);
    expect(row.status).toBe("APPROVED");
  });

  it("never claims a tier was delivered by a re-read", async () => {
    /*
     * `synced_kyc_tier` means "we successfully sent this tier". A read submits nothing, so however
     * high a tier the issuer reports back, this must not start asserting we delivered it — that
     * column is what decides whether a KYC sync still has work to do.
     */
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

  it("reports the refusal when the fresh answer is a decided no", async () => {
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
    expect(e.code).toBe("ISSUER_KYC_REJECTED");
  });

  it("does NOT read a still-pending answer as a refusal", async () => {
    /*
     * The trap in re-reading at all. Swerv answers `PENDING` with no card permission while it is
     * still looking, and treating that as "rejected — contact support" would hand the dead end back
     * to a customer who has done nothing wrong, out of the very code written to take it away. A fresh
     * `false` is held to the same rule as a stored one: it counts only once the issuer has decided.
     */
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
    // The default stub: customer exists, nothing said about cards.
    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(issuer.getCustomer).toHaveBeenCalled();
    expect(e.code).toBe("ISSUER_KYC_PENDING");
  });

  it("does not ask when the tier is genuinely not delivered yet", async () => {
    /*
     * The boundary that keeps this narrow. Somebody mid-verification has no self-contradiction to
     * resolve — the issuer has not been sent their tier — so re-reading would be asking the provider
     * a question we already know the answer to, on every visit to the card screen.
     */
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
      INSERT INTO provider_customers (user_id, provider, provider_customer_id, synced_kyc_tier, card_eligible, status)
      VALUES ('${USER}', 'swerv', '${CUSTOMER}', 2, true, 'APPROVED');
    `);

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(issuer.getCustomer).not.toHaveBeenCalled();
    expect(e.eligible).toBe(true);
  });

  it("degrades to waiting when the issuer cannot be reached", async () => {
    // A provider outage must not break the card screen; it must make it say "still verifying".
    await seedTierDeliveredButUnknown();
    issuer.getCustomer.mockRejectedValue(new Error("504 Gateway Timeout"));

    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(e.code).toBe("ISSUER_KYC_PENDING");
    expect(e.message).not.toMatch(/error|timeout|gateway/i);
  });

  it("degrades to waiting for an issuer with no customer-read concept", async () => {
    // `getCustomer` is optional on the issuer seam, and calling it blindly would throw a TypeError.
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

  it("applies to naira cards too, since they share the Swerv customer", async () => {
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

    expect(e.eligible).toBe(true);
  });
});


/**
 * The postcode gate.
 * ─────────────────────────────────────────────────────────────────────────────
 * Swerv requires a postcode on its customer KYC and 9PSB requires one nowhere, so PulsePay never
 * collected it and every customer who onboarded before the field existed has none. That made every
 * USD card impossible, and the failure surfaced as an unexplained provider refusal.
 *
 * The tests below fix the behaviour that decides whether a customer can act on it: a gap only they
 * can fill has to be reported as theirs to fill, and reported BEFORE anything that says "wait".
 */
describe("details only the customer can supply", () => {
  it("names a missing postcode instead of blaming the issuer", async () => {
    /*
     * The whole point. Reporting this as ISSUER_KYC_PENDING — "being processed by our card partner" —
     * would tell the customer to wait for something that cannot happen without them, and the wait ends
     * in a support ticket rather than a card.
     */
    await seedUser({ postal_code: null });
    const e = await kycSync.cardEligibilityFor(USER, "USD");

    expect(e.eligible).toBe(false);
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
    expect(e.missingDetails).toEqual(["postalCode"]);
    expect(e.message).toMatch(/postcode/i);
    // It must not read as "wait", and must not send them to support.
    expect(e.message).not.toMatch(/processed|being reviewed|check back/i);
    expect(e.message).not.toMatch(/contact support/i);
  });

  it("is checked BEFORE the issuer record, so it is not masked by a pending sync", async () => {
    /*
     * Ordering is the property. A customer with no postcode AND no issuer customer yet would otherwise
     * be told to wait a couple of minutes — forever, because the sync refuses on the missing postcode
     * every time it runs.
     */
    await seedUser({ postal_code: null });
    // No provider_customers row at all: the ISSUER_CUSTOMER_MISSING branch would fire next.
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
    expect(e.code).not.toBe("ISSUER_CUSTOMER_MISSING");
  });

  it("still puts the KYC tier first, because that gate has its own flow", async () => {
    /*
     * A Tier 1 customer needs their identity document, not their postcode. Sending them to a profile
     * form that cannot collect a document would be a dead end.
     */
    await seedUser({ kyc_tier: 1, postal_code: null });
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.code).toBe("KYC_TIER_REQUIRED");
  });

  it("reports city as well, since Swerv requires it and onboarding does not", async () => {
    /*
     * The other half of the same fault. Both the profile builder and Swerv require `city`, while
     * onboarding writes `city: city || null` and its own comment says the field is optional — so a
     * customer who skipped it had NO address forwarded at all, and no way to discover why.
     */
    await seedUser({ city: null });
    const e = await kycSync.cardEligibilityFor(USER, "USD");
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
    expect(e.missingDetails).toContain("city");
  });

  it("says nothing when the profile is complete", async () => {
    await seedUser();
    expect(await kycSync.missingCardDetails(USER)).toEqual([]);
  });

  it("gates NGN on the postcode too, because the naira card is issued by Swerv", async () => {
    /*
     * Reversed on 2026-09-07, and the reversal is the fix rather than a concession.
     *
     * This said: "9PSB requires a postcode in none of its payloads. Blocking a naira card on one
     * would invent a requirement to satisfy a different provider's form." That was true when naira
     * cards were going to be issued by 9PSB — or by nobody, which is what actually happened.
     *
     * Naira cards are now Swerv Verve cards on the same customer record as the dollar card, so the
     * postcode is that card's own issuer's requirement, not a foreign one. 9PSB still asks for no
     * postcode anywhere, and nothing on the 9PSB side gates on one.
     */
    await seedUser({ postal_code: null });
    const e = await kycSync.cardEligibilityFor(USER, "NGN");
    expect(e.code).toBe("CARD_DETAILS_REQUIRED");
    expect(e.missingDetails).toContain("postalCode");
  });
});


/**
 * An identity already registered to a different customer at the issuer.
 *
 * Swerv enforces one BVN per customer and answers "BVN has been used by another customer". Observed
 * live: a customer's tier-2 sync could never complete because their BVN was attached to a second
 * Swerv customer created earlier.
 *
 * On the ordinary retry path that burns twelve attempts over a day and then abandons the row, while
 * the customer reads "your verification is being processed" — a sentence that will never come true.
 * Nothing about the profile PulsePay holds is wrong, and no number of retries frees a BVN.
 */
describe("an identity claimed by another customer at the issuer", () => {
  const source = readFileSync(join(__dirname, "..", "kycSync.ts"), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("is recognised from the provider's wording", () => {
    // Swerv sends no code for it, so the string is the only signal available.
    expect(code).toMatch(/has been used by another customer/i);
  });

  it("stops rather than retrying, because retrying cannot free a BVN", () => {
    /*
     * `skipped` is the terminal-but-not-broken state: it records the reason and stops. `failed`
     * would reschedule, and twelve pointless attempts is how a real blocker gets buried under a
     * generic "abandoned after 12 attempts".
     */
    const branch = code.slice(
      code.indexOf("has been used by another customer"),
      code.indexOf("has been used by another customer") + 400,
    );
    expect(branch).toMatch(/kind:\s*"skipped"/);
  });

  it("says an operator has to act, since the customer cannot fix it", () => {
    // The customer supplied nothing wrong. Telling them to try again would be a lie.
    expect(code).toMatch(/operator must free or merge/i);
  });

  it("stays narrow, so an unrelated provider error still retries", () => {
    /*
     * The guard is a single specific phrase. A timeout, a 500 or a validation complaint must keep
     * its retries — those genuinely do resolve themselves.
     */
    expect(code).toMatch(/return \{ kind: "failed", detail: message \};/);
  });
});
