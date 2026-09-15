/**
 * `synced_kyc_tier` must be the tier that was SENT, not the tier that was intended.
 *
 * ## The defect, caught in production a minute after it happened
 *
 * `syncOne` has two branches. With no issuer customer yet it calls `createCustomer`, which is handed
 * six fields — first name, last name, email, BVN, date of birth, phone. That is the tier-1 identity.
 * It carries no identity document and no address, because those are arguments to `submitCustomerKyc`,
 * which is the other branch.
 *
 * Both branches then ran the same unconditional write:
 *
 *     saveProviderCustomer({ ..., syncedKycTier: tier })
 *
 * So a TIER-2 row that took the CREATE path recorded "tier 2 has been delivered to the issuer", and
 * the queue row was marked `synced`, which is terminal. Observed on a live customer:
 *
 *     card_kyc_sync:      status = synced   operation = create_customer   tier = 2
 *     provider_customers: synced_kyc_tier = 2   status = PENDING (the issuer's own view)
 *     users:              street_address = ""   city = ""   postal_code = ""
 *
 * Her document and address were never sent, and because the row was `synced`, never would be. Card
 * eligibility keys on `synced_kyc_tier`, so the number that decides whether somebody may be issued a
 * card was a statement about an intention.
 *
 * It is the same shape as the placeholder-token bug fixed alongside it: the value recorded was the
 * value intended rather than the value that actually moved.
 *
 * ## Why a real database and a real drainer
 *
 * The claim is about what ends up in two tables after a provider call, and the fix depends on
 * `GREATEST` in the upsert and on which `status` the drainer writes. A source assertion cannot see
 * either. The issuer is faked — it is the one thing that genuinely cannot be exercised here — and
 * every call it receives is recorded, so the test can assert what was actually sent rather than
 * trusting the outcome.
 */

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

/** `providerCustomers` resolves its own handle; it must be the same in-memory database. */
vi.mock("../db.js", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

/**
 * A fake issuer that records every call.
 *
 * `createCustomer` deliberately accepts only the tier-1 identity shape, mirroring the real adapter, so
 * the test can assert that a document and an address were never handed to it — which is the whole
 * reason a creation cannot be reported as a tier-2 delivery.
 */
const issuer = vi.hoisted(() => ({
  creates: [] as Array<Record<string, unknown>>,
  submits: [] as Array<Record<string, unknown>>,
  nextCustomerId: "cus_first",
  submitThrows: null as string | null,
}));

vi.mock("../cards/issuer", () => ({
  cardIssuerName: () => "swerv",
  cardIssuingConfigured: () => true,
  cardIssuerFor: () => ({
    createCustomer: async (input: Record<string, unknown>) => {
      issuer.creates.push(input);
      return { customerId: issuer.nextCustomerId, status: "PENDING", cardEligible: null };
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

const { drainCardKycSync } = await import("../cards/kycSync");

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

    // The creation happened, and it carried no document and no address, which is the point.
    expect(issuer.creates).toHaveLength(1);
    expect(issuer.submits).toHaveLength(0);
    expect(Object.keys(issuer.creates[0]!).sort()).toEqual(
      ["bvn", "dateOfBirth", "email", "firstName", "lastName", "phone"].sort(),
    );

    expect((await mapping())?.synced_kyc_tier).toBe(1);
    expect(stats.synced).toBe(0);
    expect(stats.advanced).toBe(1);
  });

  it("stays due instead of being closed as synced", async () => {
    /*
     * The half that made the false record permanent. `synced` is terminal — the drainer only reads
     * `pending` and `failed` — so marking it synced meant the outstanding submission could never happen.
     */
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
    // The submission carries what a creation could not.
    expect((issuer.submits[0] as any).customerId).toBe("cus_first");
    expect((issuer.submits[0] as any).profile.documentNumber).toBe("11111111111");
    expect((issuer.submits[0] as any).profile.address.postalCode).toBe("101241");

    expect(second.synced).toBe(1);
    expect((await queueRow())?.status).toBe("synced");
    expect((await mapping())?.synced_kyc_tier).toBe(2);
  });

  it("spends an attempt, so a row that only ever creates cannot loop for ever", async () => {
    /*
     * Progress is credited by NOT applying backoff, and termination is guaranteed by spending the
     * attempt anyway. Without this, a provider that minted a fresh customer id on every call — or a
     * mapping write the next read could not see — would re-queue itself indefinitely and call the
     * issuer once per pass.
     */
    await seedUser();
    await queueTier(2);

    await drainCardKycSync();
    expect((await queueRow())?.attempts).toBe(1);
  });
});

describe("what must not change", () => {
  it("still reports a TIER 1 creation as synced, because that is the delivery", async () => {
    /*
     * The fix must not turn every creation into an outstanding submission. For a tier-1 row the
     * creation IS the tier, and there is nothing further to send.
     */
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
    /*
     * `GREATEST` in the upsert, asserted rather than assumed: a tier-1 row draining after a genuine
     * tier-2 submission must not rewrite the record down to 1 and re-open a closed verification.
     */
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
    /*
     * `advanced` means "the provider call succeeded but delivered a lower tier". A refused submission
     * is a failure and must keep its backoff, or a broken profile would retry once per pass for ever.
     */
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
    // Backed off, not due immediately.
    expect(row?.due).toBe(false);
    expect((await mapping())?.synced_kyc_tier).toBe(1);
  });
});
