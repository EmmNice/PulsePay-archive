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
    const result = await storage.getVirtualAccountByNumber(OWNED_ACCOUNT_NUMBER);
    expect(result?.user.id).not.toBe(CALLER_ID);
    expect(result?.user.id).toBe(OWNER_ID);
  });

  it("matches on the account number regardless of what bank code a caller would have claimed", async () => {
    const result = await storage.getVirtualAccountByNumber(OWNED_ACCOUNT_NUMBER);
    expect(result).toBeDefined();
    expect(result?.accountNumber).toBe(OWNED_ACCOUNT_NUMBER);
  });
});

describe("what changes once the account is marked inactive", () => {
  it("a deactivated virtual account is still found by the lookup", async () => {
    await testDb
      .update(virtualAccounts)
      .set({ isActive: false })
      .where(eq(virtualAccounts.accountNumber, OWNED_ACCOUNT_NUMBER));

    const result = await storage.getVirtualAccountByNumber(OWNED_ACCOUNT_NUMBER);
    expect(result).toBeDefined();
    expect(result?.user.id).toBe(OWNER_ID);
  });
});
