/**
 * `POST /api/transfers/external` must refuse a disbursement to an account we
 * already know is a PulsePay customer's own account — regardless of what the
 * client claims about it.
 *
 * ## Why this exists
 *
 * 9PSB has confirmed PulsePay-to-PulsePay transfers are supported, which turns
 * "is this account ours" from a UX nicety into a real routing decision.
 * `/resolve-account` already checks our own `virtual_accounts` table first and
 * tells the client when an account number belongs to another PulsePay customer
 * — but that is advisory. The client decides which endpoint to call next, and
 * before this fix `/api/transfers/external` took `bankCode` and `accountName`
 * from the request body and used them to build a real 9PSB disbursement with no
 * check that `accountNumber` was not, in fact, one of our own.
 *
 * Concretely, a request shaped like:
 *
 *     POST /api/transfers/external
 *     { bankCode: "999991", accountNumber: "<a real PulsePay virtual account>",
 *       accountName: "Whoever The Caller Wants Us To Believe", amount: ... }
 *
 * would have been accepted at face value: the money would leave the platform
 * through 9PSB to fund an account that was already ours, at the wrong fee, with
 * a receipt describing a bank transfer that never needed to happen, and a
 * customer-supplied name recorded as fact.
 *
 * The fix reads `virtual_accounts` by `accountNumber` alone — the same lookup
 * `/resolve-account` and `/api/users/by-account` already use — before any of
 * the caller's other fields are trusted, and refuses the whole request if it
 * matches. The decision is made from our own verified mapping, never from the
 * client's `bankCode`.
 *
 * ## Why a real database
 *
 * The thing under test IS the lookup against `virtual_accounts`. Mocking
 * `storage.getVirtualAccountByNumber` would only prove the route calls a
 * function we already know it calls; it would not catch the lookup itself
 * matching on the wrong column, joining the wrong table, or being skipped
 * entirely for some code path. PGlite runs real Postgres in-process, so this
 * exercises the actual query.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

import { vi } from "vitest";
vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { storage } = await import("../storage");
const { virtualAccounts } = schema;

const OWNER_ID = "owner-1";
const CALLER_ID = "caller-1";
const OWNED_ACCOUNT_NUMBER = "1100072516";
const GENUINE_EXTERNAL_ACCOUNT_NUMBER = "0123456789";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email text,
      first_name text,
      last_name text,
      postal_code                   varchar
    );
    CREATE TABLE virtual_accounts (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      account_reference text NOT NULL UNIQUE,
      account_name text NOT NULL,
      account_number text NOT NULL,
      bank_name text NOT NULL,
      bank_code text,
      all_accounts text,
      contract_code text,
      currency_code text DEFAULT 'NGN',
      -- Which integration opened the account. Mirrors the model, including the
      -- fail-closed 'legacy' default.
      provider text NOT NULL DEFAULT 'legacy',
      provider_tier text,
      provider_tier_checked_at timestamp,
      provider_upgrade_requested_tier text,
      provider_upgrade_requested_at timestamp,
      is_active boolean DEFAULT true,
      created_at timestamp DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM virtual_accounts; DELETE FROM users;
    INSERT INTO users (id, email, first_name, last_name) VALUES
      ('${OWNER_ID}', 'ada@example.com', 'Ada', 'Lovelace'),
      ('${CALLER_ID}', 'grace@example.com', 'Grace', 'Hopper');
  `);
  await testDb.insert(virtualAccounts).values({
    userId: OWNER_ID,
    accountReference: "REF-OWNER-1",
    accountName: "ADA LOVELACE",
    accountNumber: OWNED_ACCOUNT_NUMBER,
    bankName: "9 Payment Service Bank",
    bankCode: "120001",
    // A real, current-provider account. Stated explicitly because the column now
    // defaults to 'legacy' — a seed that omitted it would be excluded from the reads
    // under test and the failure would look like a lookup bug.
    provider: "psb",
  });
});

afterAll(async () => {
  await client.close();
});

describe("the ownership lookup the route relies on", () => {
  it("finds a PulsePay account by number alone, independent of any claimed bank code", async () => {
    const result = await storage.getVirtualAccountByNumber(OWNED_ACCOUNT_NUMBER);
    expect(result).toBeDefined();
    expect(result?.user.id).toBe(OWNER_ID);
  });

  it("finds nothing for an account number that is genuinely external", async () => {
    const result = await storage.getVirtualAccountByNumber(GENUINE_EXTERNAL_ACCOUNT_NUMBER);
    expect(result).toBeUndefined();
  });

  it("is unaffected by which user is asking — ownership is a property of the account, not the caller", async () => {
    // The route calls this with no userId filter at all: the question is "does
    // ANY PulsePay customer own this account", not "does the caller own it".
    const result = await storage.getVirtualAccountByNumber(OWNED_ACCOUNT_NUMBER);
    expect(result?.user.id).not.toBe(CALLER_ID);
    expect(result?.user.id).toBe(OWNER_ID);
  });

  it("matches on the account number regardless of what bank code a caller would have claimed", async () => {
    /*
     * This is the shape of the spoofing attempt: a real PulsePay account
     * number, paired with an arbitrary bank code that has nothing to do with
     * how that account is actually held (e.g. bankCode "999991" — an unrelated
     * real Nigerian bank). `getVirtualAccountByNumber` takes only the account
     * number and does not accept a bank code at all, so there is no parameter
     * a caller could use to influence this lookup — the route's guard cannot
     * be talked past by choosing a different bankCode, because the check never
     * looks at it.
     */
    const result = await storage.getVirtualAccountByNumber(OWNED_ACCOUNT_NUMBER);
    expect(result).toBeDefined();
    expect(result?.accountNumber).toBe(OWNED_ACCOUNT_NUMBER);
  });
});

describe("what changes once the account is marked inactive", () => {
  it("a deactivated virtual account is still found by the lookup", async () => {
    /*
     * The route's safety property must not depend on `is_active`. An account
     * that is ours but has been deactivated for some other reason (closure in
     * progress, a provider-side issue) is still ours, and disbursing to it via
     * 9PSB as though it were an unrelated external account would be just as
     * wrong as doing so for an active one.
     */
    await testDb
      .update(virtualAccounts)
      .set({ isActive: false })
      .where(eq(virtualAccounts.accountNumber, OWNED_ACCOUNT_NUMBER));

    const result = await storage.getVirtualAccountByNumber(OWNED_ACCOUNT_NUMBER);
    expect(result).toBeDefined();
    expect(result?.user.id).toBe(OWNER_ID);
  });
});
