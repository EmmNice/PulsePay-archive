import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { and, eq } from "drizzle-orm";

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

const { storage } = await import("../storage");
const { buildOnboardingStatus, isCurrentProviderAccount } = await import("../onboarding");
const {
  virtualAccounts,
  VIRTUAL_ACCOUNT_PROVIDER_PSB,
  VIRTUAL_ACCOUNT_PROVIDER_LEGACY,
} = schema;

const MIGRATED_USER = "user-migrated";
const LEGACY_ONLY_USER = "user-legacy-only";
const OTHER_LEGACY_USER = "user-legacy-other";
const CLEAN_USER = "user-clean";

const LEGACY_COLLECTION_ACCOUNT = "9098115792";
const PSB_ACCOUNT_MIGRATED = "1100072516";
const PSB_ACCOUNT_CLEAN = "1100040229";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email text,
      first_name text,
      last_name text,
      kyc_tier integer DEFAULT 0,
      is_verified boolean DEFAULT true,
      phone_verified boolean DEFAULT true,
      -- 'COMPLETE' is the terminal value onboardingComplete() recognises.
      onboarding_step text DEFAULT 'COMPLETE',
      date_of_birth text,
      gender text,
      street_address text,
      state text,
      lga text,
      -- The retired provider's reference column, renamed by migrate_provider_rename.ts
      -- from monnify_account_reference. Every customer of that era has it populated.
      wallet_account_reference text,
      wallet_provisioning_error text,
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

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM virtual_accounts; DELETE FROM users;
    /*
     * Date of birth and gender are populated because a tier-1 customer always has both —
     * identity verification writes them — and buildOnboardingStatus now checks whether a
     * customer can actually be provisioned before offering them an account.
     *
     * Without them these fixtures described someone who cannot be provisioned at all, so
     * the status correctly answered COMPLETE_ONBOARDING rather than GENERATE_ACCOUNT and
     * these tests failed. The assertions were right; the fixture was not a real customer.
     */
    INSERT INTO users (id, email, first_name, last_name, kyc_tier, wallet_account_reference, date_of_birth, gender) VALUES
      ('${MIGRATED_USER}',    'migrated@example.com', 'Ada',   'Obi',    1, '${LEGACY_COLLECTION_ACCOUNT}', '1990-05-12', 'female'),
      ('${LEGACY_ONLY_USER}', 'legacy@example.com',   'Musa',  'Bello',  1, '${LEGACY_COLLECTION_ACCOUNT}', '1988-01-04', 'male'),
      ('${OTHER_LEGACY_USER}','other@example.com',    'Ngozi', 'Eze',    1, '${LEGACY_COLLECTION_ACCOUNT}', '1993-11-20', 'female'),
      ('${CLEAN_USER}',       'clean@example.com',    'Tolu',  'Ade',    1, 'PPCLEAN',                      '1995-07-08', 'male');
  `);

  await testDb.insert(virtualAccounts).values([
    {
      userId: MIGRATED_USER,
      accountReference: "MONNIFY-REF-MIGRATED",
      accountName: "ADA OBI",
      accountNumber: LEGACY_COLLECTION_ACCOUNT,
      bankName: "Wema Bank (Dev)",
      bankCode: "035",
      contractCode: "MNFY_CONTRACT_1",
      provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY,
      isActive: true,
    },
    {
      userId: MIGRATED_USER,
      accountReference: "PP" + MIGRATED_USER,
      accountName: "PP / OBI ADA",
      accountNumber: PSB_ACCOUNT_MIGRATED,
      bankName: "9PSB",
      bankCode: "120001",
      provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
      isActive: true,
    },
    {
      userId: LEGACY_ONLY_USER,
      accountReference: "MONNIFY-REF-LEGACY-1",
      accountName: "MUSA BELLO",
      accountNumber: LEGACY_COLLECTION_ACCOUNT,
      bankName: "Wema Bank (Dev)",
      bankCode: "035",
      provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY,
      isActive: true,
    },
    {
      userId: OTHER_LEGACY_USER,
      accountReference: "MONNIFY-REF-LEGACY-2",
      accountName: "NGOZI EZE",
      accountNumber: LEGACY_COLLECTION_ACCOUNT,
      bankName: "Wema Bank (Dev)",
      bankCode: "035",
      provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY,
      isActive: true,
    },
    {
      userId: CLEAN_USER,
      accountReference: "PP" + CLEAN_USER,
      accountName: "PP / ADE TOLU",
      accountNumber: PSB_ACCOUNT_CLEAN,
      bankName: "9PSB",
      bankCode: "120001",
      provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
      isActive: true,
    },
  ]);
});

async function onboardingUser(userId: string) {
  const [row] = await testDb
    .select({
      id: schema.users.id,
      kycTier: schema.users.kycTier,
      isVerified: schema.users.isVerified,
      phoneVerified: schema.users.phoneVerified,
      onboardingStep: schema.users.onboardingStep,
      dateOfBirth: schema.users.dateOfBirth,
      gender: schema.users.gender,
      streetAddress: schema.users.streetAddress,
      state: schema.users.state,
      lga: schema.users.lga,
      walletAccountReference: schema.users.walletAccountReference,
      walletProvisioningError: schema.users.walletProvisioningError,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row;
}

describe("(1,3) a customer who moved from Monnify to 9PSB gets ONLY the 9PSB account", () => {
  it("returns the 9PSB account, not the Wema one, even though both rows exist", async () => {
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    expect(account?.accountNumber).toBe(PSB_ACCOUNT_MIGRATED);
    expect(account?.provider).toBe(VIRTUAL_ACCOUNT_PROVIDER_PSB);
  });

  it("never returns the legacy account number or bank under any circumstance", async () => {
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    expect(account?.accountNumber).not.toBe(LEGACY_COLLECTION_ACCOUNT);
    expect(account?.bankName ?? "").not.toMatch(/wema/i);
  });

  it("does not prefer the legacy row just because it was created first", async () => {
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    expect(account?.accountReference).toBe("PP" + MIGRATED_USER);
  });
});

describe("(2) a legacy Monnify/Wema record in the database is inert", () => {
  it("is still physically present — it is retained, not deleted", async () => {
    const rows = await testDb
      .select()
      .from(virtualAccounts)
      .where(eq(virtualAccounts.userId, MIGRATED_USER));
    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.provider === VIRTUAL_ACCOUNT_PROVIDER_LEGACY)).toBe(true);
  });

  it("is invisible to the customer-facing account lookup", async () => {
    const account = await storage.getVirtualAccount(LEGACY_ONLY_USER);
    expect(account).toBeUndefined();
  });

  it("cannot be resurrected by deactivating the 9PSB row", async () => {
    await testDb
      .update(virtualAccounts)
      .set({ isActive: false })
      .where(
        and(
          eq(virtualAccounts.userId, MIGRATED_USER),
          eq(virtualAccounts.provider, VIRTUAL_ACCOUNT_PROVIDER_PSB),
        ),
      );
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    expect(account).toBeUndefined();
  });
});

describe("(4) when the 9PSB account is unavailable the answer is 'none', not a legacy account", () => {
  it("a customer with only a legacy row is reported as having no account", async () => {
    const account = await storage.getVirtualAccount(LEGACY_ONLY_USER);
    expect(account).toBeUndefined();
  });

  it("and is told to GENERATE one, not that they already have one", async () => {
    const user = await onboardingUser(LEGACY_ONLY_USER);
    const status = buildOnboardingStatus(user, null);
    expect(status.account.provisioned).toBe(false);
    expect(status.account.nextAction).toBe("GENERATE_ACCOUNT");
  });

  it("a legacy row passed to the resolver does not count as provisioned", async () => {
    const user = await onboardingUser(LEGACY_ONLY_USER);
    const status = buildOnboardingStatus(user, { provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY });
    expect(status.account.provisioned).toBe(false);
    expect(status.account.nextAction).toBe("GENERATE_ACCOUNT");
  });
});

describe("(5,6) the account is resolved from the backend, so install state cannot change it", () => {
  it("a fresh lookup with no prior state returns the 9PSB account", async () => {
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    expect(account?.accountNumber).toBe(PSB_ACCOUNT_MIGRATED);
  });

  it("the server never returns a legacy account for a client to cache in the first place", async () => {
    for (const userId of [MIGRATED_USER, LEGACY_ONLY_USER, CLEAN_USER]) {
      const account = await storage.getVirtualAccount(userId);
      if (account) {
        expect(account.provider).toBe(VIRTUAL_ACCOUNT_PROVIDER_PSB);
        expect(account.accountNumber).not.toBe(LEGACY_COLLECTION_ACCOUNT);
      }
    }
  });
});

describe("(7) bank name and account number always belong to the same record", () => {
  it("returns them from a single row, so they cannot describe different accounts", async () => {
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    expect(account).toBeDefined();
    expect(account?.accountNumber).toBe(PSB_ACCOUNT_MIGRATED);
    expect(account?.bankName).toBe("9PSB");
    expect(account?.provider).toBe(VIRTUAL_ACCOUNT_PROVIDER_PSB);

    const [row] = await testDb
      .select()
      .from(virtualAccounts)
      .where(eq(virtualAccounts.accountReference, account!.accountReference));
    expect(row.accountNumber).toBe(account!.accountNumber);
    expect(row.bankName).toBe(account!.bankName);
  });

  it("a Wema bank name can never accompany a 9PSB account number", async () => {
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    const pairing = `${account?.bankName} ${account?.accountNumber}`;
    expect(pairing).not.toMatch(/wema/i);
  });
});

describe("(8) a customer can never receive another customer's account", () => {
  it("each customer resolves to their own account only", async () => {
    const migrated = await storage.getVirtualAccount(MIGRATED_USER);
    const clean = await storage.getVirtualAccount(CLEAN_USER);
    expect(migrated?.accountNumber).toBe(PSB_ACCOUNT_MIGRATED);
    expect(clean?.accountNumber).toBe(PSB_ACCOUNT_CLEAN);
    expect(migrated?.accountNumber).not.toBe(clean?.accountNumber);
  });

  it("a number shared by two customers attributes to NEITHER of them", async () => {
    const owner = await storage.resolveAccountOwner(LEGACY_COLLECTION_ACCOUNT);
    expect(owner).toBeNull();
  });

  it("attribution of a legitimate 9PSB number still works and names the right customer", async () => {
    expect(await storage.resolveAccountOwner(PSB_ACCOUNT_MIGRATED)).toBe(MIGRATED_USER);
    expect(await storage.resolveAccountOwner(PSB_ACCOUNT_CLEAN)).toBe(CLEAN_USER);
  });

  it("attribution ignores legacy rows even when only ONE customer holds the number", async () => {
    await testDb
      .delete(virtualAccounts)
      .where(eq(virtualAccounts.accountReference, "MONNIFY-REF-LEGACY-2"));
    await testDb
      .delete(virtualAccounts)
      .where(eq(virtualAccounts.accountReference, "MONNIFY-REF-MIGRATED"));

    const rows = await testDb
      .select()
      .from(virtualAccounts)
      .where(eq(virtualAccounts.accountNumber, LEGACY_COLLECTION_ACCOUNT));
    expect(rows).toHaveLength(1);

    expect(await storage.resolveAccountOwner(LEGACY_COLLECTION_ACCOUNT)).toBeNull();
  });
});

describe("(9) a historical provider record cannot become the active account", () => {
  it("is not promoted when the customer has no other account", async () => {
    const account = await storage.getVirtualAccount(OTHER_LEGACY_USER);
    expect(account).toBeUndefined();
  });

  it("is not promoted by the legacy wallet_account_reference column", async () => {
    const user = await onboardingUser(LEGACY_ONLY_USER);
    expect(user.walletAccountReference).toBe(LEGACY_COLLECTION_ACCOUNT);

    expect(await storage.resolveAccountOwner(LEGACY_COLLECTION_ACCOUNT)).toBeNull();
    expect(await storage.getVirtualAccount(LEGACY_ONLY_USER)).toBeUndefined();
  });

  it("cannot be relabelled into approval by editing its bank name", async () => {
    await testDb
      .update(virtualAccounts)
      .set({ bankName: "9PSB", bankCode: "120001" })
      .where(eq(virtualAccounts.accountReference, "MONNIFY-REF-LEGACY-1"));

    const account = await storage.getVirtualAccount(LEGACY_ONLY_USER);
    expect(account).toBeUndefined();
    expect(await storage.resolveAccountOwner(LEGACY_COLLECTION_ACCOUNT)).toBeNull();
  });
});

describe("isCurrentProviderAccount judges the stored provider, nothing else", () => {
  it.each([
    ["a 9PSB row", { provider: VIRTUAL_ACCOUNT_PROVIDER_PSB }, true],
    ["a legacy row", { provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY }, false],
    ["an unknown provider", { provider: "monnify" }, false],
    ["an empty provider", { provider: "" }, false],
    ["a null provider", { provider: null }, false],
    ["no provider field at all", {}, false],
    ["null", null, false],
    ["undefined", undefined, false],
  ])("%s", (_label, account, expected) => {
    expect(isCurrentProviderAccount(account as any)).toBe(expected);
  });

  it("is not fooled by a bank name", () => {
    expect(isCurrentProviderAccount({ bankName: "9PSB" } as any)).toBe(false);
    expect(isCurrentProviderAccount({ provider: VIRTUAL_ACCOUNT_PROVIDER_PSB, bankName: null } as any)).toBe(true);
  });
});

describe("the database itself refuses two active rows on one account number", () => {
  it("rejects a second active row carrying an existing active number", async () => {
    await client.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS virtual_accounts_active_account_number_idx
        ON virtual_accounts (account_number) WHERE is_active;
    `).catch(() => {
    });

    await testDb
      .delete(virtualAccounts)
      .where(eq(virtualAccounts.accountReference, "MONNIFY-REF-LEGACY-2"));
    await testDb
      .delete(virtualAccounts)
      .where(eq(virtualAccounts.accountReference, "MONNIFY-REF-MIGRATED"));
    await client.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS virtual_accounts_active_account_number_idx
        ON virtual_accounts (account_number) WHERE is_active;
    `);

    await expect(
      testDb.insert(virtualAccounts).values({
        userId: CLEAN_USER,
        accountReference: "DUPLICATE-ATTEMPT",
        accountName: "SOMEONE ELSE",
        accountNumber: LEGACY_COLLECTION_ACCOUNT,
        bankName: "9PSB",
        provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
        isActive: true,
      }),
    ).rejects.toThrow();

    await client.exec(`DROP INDEX IF EXISTS virtual_accounts_active_account_number_idx;`);
  });
});
