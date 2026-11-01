import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

vi.mock("../db.js", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const issuer = vi.hoisted(() => ({
  creates: [] as Array<Record<string, unknown>>,
  submits: [] as Array<Record<string, unknown>>,
  nextCustomerId: "cus_first",
  submitThrows: null as string | null,
  createKycError: null as string | null,
}));

vi.mock("../cards/issuer", () => ({
  cardIssuerName: () => "swerv",
  cardIssuingConfigured: () => true,
  cardIssuerFor: () => ({
    createCustomer: async (input: Record<string, unknown>) => {
      issuer.creates.push(input);
      return {
        customerId: issuer.nextCustomerId,
        status: "PENDING",
        cardEligible: null,
        ...(issuer.createKycError ? { kycError: issuer.createKycError } : {}),
      };
    },
    submitCustomerKyc: async (input: Record<string, unknown>) => {
      issuer.submits.push(input);
      if (issuer.submitThrows) throw new Error(issuer.submitThrows);
      return { customerId: String((input as any).customerId), status: "APPROVED", cardEligible: true };
    },
  }),
}));

vi.mock("../kyc", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  decryptPii: (value: string) => String(value).replace(/^plain:/, ""),
}));

const { drainCardKycSync, requeueRejectedBasicKyc } = await import("../cards/kycSync");

const USER = "user-no-issuer-customer";

async function seedUser(patch: Record<string, unknown> = {}) {
  const cols: Record<string, unknown> = {
    id: USER,
    email: "ada@example.com",
    first_name: "Ada",
    last_name: "Obi",
    phone: "08012345678",
    kyc_tier: 2,
    bvn_verified: true,
    nin_verified: true,
    identity_status: "VERIFIED",
    date_of_birth: "1994-04-01",
    bvn_encrypted: "plain:22222222222",
    nin_encrypted: "plain:11111111111",
    kyc_id_type: "NIN",
    street_address: "14B Adeola Odeku Street",
    city: "Lagos",
    state: "Lagos",
    postal_code: "101241",
    ...patch,
  };
  const keys = Object.keys(cols);
  await client.query(
    `INSERT INTO users (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
    keys.map((k) => cols[k]),
  );
}

const queueRow = async (tier = 2) =>
  (
    await client.query<{ status: string; operation: string | null; attempts: number; due: boolean }>(
      `SELECT status, operation, attempts, next_attempt_at <= now() AS due
         FROM card_kyc_sync WHERE user_id = $1 AND tier = $2`,
      [USER, tier],
    )
  ).rows[0];

const mapping = async () =>
  (
    await client.query<{ provider_customer_id: string; synced_kyc_tier: number | null; status: string }>(
      `SELECT provider_customer_id, synced_kyc_tier, status
         FROM provider_customers WHERE user_id = $1`,
      [USER],
    )
  ).rows[0];

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      email text, first_name text, last_name text, middle_name text, phone text,
      kyc_tier integer NOT NULL DEFAULT 0,
      bvn_verified boolean DEFAULT false,
      nin_verified boolean DEFAULT false,
      identity_status text,
      date_of_birth text, date_of_birth_encrypted text,
      gender text, place_of_birth text,
      bvn_encrypted text, nin_encrypted text,
      kyc_id_type text, kyc_id_number_encrypted text,
      street_address text, city text, state text, lga text, postal_code text
    );
    CREATE TABLE card_kyc_sync (
      id serial PRIMARY KEY,
      user_id text NOT NULL, provider text NOT NULL, tier integer NOT NULL,
      status text NOT NULL, attempts integer NOT NULL DEFAULT 0,
      operation text, last_error text,
      next_attempt_at timestamptz, synced_at timestamptz,
      claim_token uuid, lease_expires_at timestamptz,
      provider_call_started_at timestamptz, provider_accepted_at timestamptz,
      customer_create_started_at timestamptz, customer_create_accepted_at timestamptz,
      review_after timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (user_id, provider, tier)
    );
    CREATE TABLE provider_customers (
      id serial PRIMARY KEY,
      user_id text NOT NULL, provider text NOT NULL,
      provider_customer_id text NOT NULL,
      status text, tier text,
      synced_kyc_tier integer, card_eligible boolean,
      last_synced_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (user_id, provider)
    );
  `);
});

beforeEach(async () => {
  issuer.creates.length = 0;
  issuer.submits.length = 0;
  issuer.nextCustomerId = "cus_first";
  issuer.submitThrows = null;
  issuer.createKycError = null;
  await client.exec(
    "DELETE FROM card_kyc_sync; DELETE FROM provider_customers; DELETE FROM users;",
  );
});

async function queueTier(tier: number) {
  await client.query(
    `INSERT INTO card_kyc_sync (user_id, provider, tier, status, next_attempt_at)
     VALUES ($1, 'swerv', $2, 'pending', now())`,
    [USER, tier],
  );
}

describe("a tier-2 row that has to create the customer first", () => {
  it("records the tier it delivered — 1 — and not the tier it is for", async () => {
    await seedUser();
    await queueTier(2);

    const stats = await drainCardKycSync();

    expect(issuer.creates).toHaveLength(1);
    expect(issuer.submits).toHaveLength(0);
    expect(Object.keys(issuer.creates[0]!).sort()).toEqual(
      // Swerv's tier ONE needs the address, so registration carries it.
      ["address", "bvn", "dateOfBirth", "email", "firstName", "lastName", "phone"].sort(),
    );

    expect((await mapping())?.synced_kyc_tier).toBe(1);
    expect(stats.synced).toBe(0);
    expect(stats.advanced).toBe(1);
  });

  it("stays due instead of being closed as synced", async () => {
    await seedUser();
    await queueTier(2);

    await drainCardKycSync();

    const row = await queueRow();
    expect(row?.status).toBe("pending");
    expect(row?.due).toBe(true);
    expect(row?.operation).toBe("create_customer");
  });

  it("delivers the real tier on the next pass, now that a customer id exists", async () => {
    await seedUser();
    await queueTier(2);

    await drainCardKycSync();
    const second = await drainCardKycSync();

    expect(issuer.creates).toHaveLength(1);
    expect(issuer.submits).toHaveLength(1);
    expect((issuer.submits[0] as any).customerId).toBe("cus_first");
    expect((issuer.submits[0] as any).profile.documentNumber).toBe("11111111111");
    expect((issuer.submits[0] as any).profile.address.postalCode).toBe("101241");

    expect(second.synced).toBe(1);
    expect((await queueRow())?.status).toBe("synced");
    expect((await mapping())?.synced_kyc_tier).toBe(2);
  });

  it("spends an attempt, so a row that only ever creates cannot loop for ever", async () => {
    await seedUser();
    await queueTier(2);

    await drainCardKycSync();
    expect((await queueRow())?.attempts).toBe(1);
  });
});

describe("what must not change", () => {
  it("still reports a TIER 1 creation as synced, because that is the delivery", async () => {
    await seedUser({ kyc_tier: 1 });
    await queueTier(1);

    const stats = await drainCardKycSync();

    expect(stats.synced).toBe(1);
    expect(stats.advanced).toBe(0);
    expect((await queueRow(1))?.status).toBe("synced");
    expect((await mapping())?.synced_kyc_tier).toBe(1);
    expect(issuer.submits).toHaveLength(0);
  });

  it("never lowers a tier already delivered", async () => {
    await seedUser();
    await client.query(
      `INSERT INTO provider_customers (user_id, provider, provider_customer_id, status, synced_kyc_tier)
       VALUES ($1, 'swerv', 'cus_existing', 'APPROVED', 2)`,
      [USER],
    );
    await queueTier(1);

    await drainCardKycSync();

    expect((await mapping())?.synced_kyc_tier).toBe(2);
  });

  it("reports a failed submission as failed, not as progress", async () => {
    await seedUser();
    await client.query(
      `INSERT INTO provider_customers (user_id, provider, provider_customer_id, status, synced_kyc_tier)
       VALUES ($1, 'swerv', 'cus_existing', 'PENDING', 1)`,
      [USER],
    );
    await queueTier(2);
    issuer.submitThrows = "PROVIDER_UNAVAILABLE: upstream timeout";

    const stats = await drainCardKycSync();

    expect(stats.advanced).toBe(0);
    expect(stats.retried).toBe(1);
    const row = await queueRow();
    expect(row?.status).toBe("failed");
    expect(row?.due).toBe(false);
    expect((await mapping())?.synced_kyc_tier).toBe(1);
  });
});

describe("registration that Swerv only half accepted", () => {
  it("does not count a rejected KYC as delivered, and retries KYC on the same customer", async () => {
    await seedUser({ kyc_tier: 1 });
    await queueTier(1);
    issuer.createKycError = "Invalid kyc tier: 1.";

    await drainCardKycSync();
    expect(issuer.creates).toHaveLength(1);
    expect((await mapping())?.synced_kyc_tier).toBe(0);
    const failed = await queueRow(1);
    expect(failed?.status).toBe("failed");

    await client.query(`UPDATE card_kyc_sync SET next_attempt_at = now() WHERE user_id = $1`, [USER]);
    await drainCardKycSync();
    expect(issuer.creates).toHaveLength(1);
    expect(issuer.submits).toHaveLength(1);
    expect((await mapping())?.synced_kyc_tier).toBe(1);
    expect((await queueRow(1))?.status).toBe("synced");
  });

  it("waits for an operator when Swerv says another customer already holds the BVN", async () => {
    await seedUser({ kyc_tier: 1 });
    await queueTier(1);
    issuer.createKycError = "BVN has been used by another customer";
    await drainCardKycSync();
    const row = (await client.query<{ status: string; last_error: string }>(
      `SELECT status, last_error FROM card_kyc_sync WHERE user_id = $1`, [USER],
    )).rows[0];
    expect(row?.status).toBe("skipped");
    expect(row?.last_error).toContain("identity_collision");
    expect((await mapping())?.provider_customer_id).toBe("cus_first");
    expect((await mapping())?.synced_kyc_tier).toBe(0);
  });

  it.each([
    ["no postcode", { postal_code: null }, "missing_address"],
    ["no readable BVN", { bvn_encrypted: null }, "identity_not_verified"],
  ])("sends nothing to Swerv with %s, and says why", async (_label, patch, reason) => {
    await seedUser({ kyc_tier: 1, ...patch });
    await queueTier(1);
    await drainCardKycSync();
    expect(issuer.creates).toHaveLength(0);
    const row = (await client.query<{ status: string; last_error: string }>(
      `SELECT status, last_error FROM card_kyc_sync WHERE user_id = $1`, [USER],
    )).rows[0];
    expect(row?.status).toBe("skipped");
    expect(row?.last_error).toContain(reason);
  });

  it("uses the local government area when the city was left blank", async () => {
    await seedUser({ kyc_tier: 1, city: null, lga: "Eti-Osa" });
    await queueTier(1);
    await drainCardKycSync();
    expect((issuer.creates[0] as any)?.address).toMatchObject({ city: "Eti-Osa", postalCode: "101241" });
  });

  it("puts customers registered before the fix back in the queue, once", async () => {
    await seedUser({ kyc_tier: 1 });
    await client.query(
      `INSERT INTO provider_customers (user_id, provider, provider_customer_id, status, tier, synced_kyc_tier)
       VALUES ($1, 'swerv', 'cus_old', 'PENDING', '', 1)`,
      [USER],
    );
    await client.query(
      `INSERT INTO card_kyc_sync (user_id, provider, tier, status, operation, synced_at)
       VALUES ($1, 'swerv', 1, 'synced', 'create_customer', now())`,
      [USER],
    );

    expect(await requeueRejectedBasicKyc()).toBe(1);
    expect(await requeueRejectedBasicKyc()).toBe(0);
    expect((await mapping())?.synced_kyc_tier).toBe(0);
    expect((await queueRow(1))?.status).toBe("pending");

    await drainCardKycSync();
    expect(issuer.creates).toHaveLength(0);
    expect(issuer.submits).toHaveLength(1);
    expect((issuer.submits[0] as any).customerId).toBe("cus_old");
    expect((await queueRow(1))?.status).toBe("synced");
  });
});
