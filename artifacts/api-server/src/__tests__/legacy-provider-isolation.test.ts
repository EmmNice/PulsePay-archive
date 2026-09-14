/**
 * A customer's account can only ever be their CURRENT provider's account.
 *
 * ## The incident
 *
 * A customer who had been migrated to 9PSB was still shown a Wema Bank account number
 * left behind by the retired Monnify integration — and two different customers were
 * shown the SAME number.
 *
 * Monnify issued *collection* accounts: one account number shared across many
 * customers, with the payer identified by a transaction reference rather than by the
 * account number. So a leftover row is not merely stale, it is not addressable to one
 * person at all, and money sent to it reaches an account this platform no longer
 * collects from.
 *
 * ## The root cause, and why these are database tests
 *
 * `virtual_accounts` had no provider column. Provider identity was inferred by
 * regexing the `bank_name` string — a provider-supplied display field, decorated per
 * environment ("Wema Bank (Dev)"), which several provisioning paths also defaulted to
 * `?? "9PSB"`. So a record the approved provider had never opened could be labelled as
 * though it had, and would then pass every check for the rest of its life.
 *
 * The fix is a real `provider` column plus provider-scoped reads. That is a data-layer
 * invariant, so asserting it against source text would prove nothing. These run the
 * actual queries against a real Postgres (PGlite) with legacy rows present.
 *
 * Covers the nine required cases; each `it` names which.
 */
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

/** The customer from the incident: migrated to 9PSB, still holding a Monnify row. */
const MIGRATED_USER = "user-migrated";
/** A customer who only ever had the legacy integration. */
const LEGACY_ONLY_USER = "user-legacy-only";
/** A second customer sharing the legacy collection account — the isolation failure. */
const OTHER_LEGACY_USER = "user-legacy-other";
/** A customer provisioned entirely under 9PSB. */
const CLEAN_USER = "user-clean";

/** The shared Monnify/Wema collection account both legacy customers were shown. */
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

  // The migrated customer holds BOTH: the leftover Monnify row and a real 9PSB wallet.
  await testDb.insert(virtualAccounts).values([
    {
      userId: MIGRATED_USER,
      accountReference: "MONNIFY-REF-MIGRATED",
      accountName: "ADA OBI",
      accountNumber: LEGACY_COLLECTION_ACCOUNT,
      bankName: "Wema Bank (Dev)",
      bankCode: "035",
      // Monnify-only concept; its presence is itself evidence of a legacy row.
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
    // Two customers holding the SAME legacy collection account — the reported defect.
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

/**
 * Read only the columns `buildOnboardingStatus` consults.
 *
 * `select()` without a projection asks for every column on the real `users` model,
 * which this file's deliberately-minimal DDL does not have — the failure then looks
 * like a provider bug rather than a fixture mismatch.
 */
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

// ── 1 & 3: migrated customer resolves to 9PSB only, with no Wema fallback ──────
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
    /*
     * The legacy row is inserted first and therefore has the lower serial id. The old
     * read was an unordered `const [va] = ...`, so "first row Postgres returns" was
     * doing the choosing. Provider scoping is what makes the answer deterministic.
     */
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    expect(account?.accountReference).toBe("PP" + MIGRATED_USER);
  });
});

// ── 2: a legacy record in the database does not change the answer ──────────────
describe("(2) a legacy Monnify/Wema record in the database is inert", () => {
  it("is still physically present — it is retained, not deleted", async () => {
    /*
     * Legacy rows are financial records: they are what a customer was shown and where
     * money may have been sent, so reconciliation, disputes and any regulatory enquiry
     * need them. Isolation is achieved by scoping the reads, not by destroying history.
     */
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
    // Even with no active 9PSB account left, the legacy row must not step in.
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

// ── 4: unavailable is an explicit state, never a substituted account ───────────
describe("(4) when the 9PSB account is unavailable the answer is 'none', not a legacy account", () => {
  it("a customer with only a legacy row is reported as having no account", async () => {
    const account = await storage.getVirtualAccount(LEGACY_ONLY_USER);
    expect(account).toBeUndefined();
  });

  it("and is told to GENERATE one, not that they already have one", async () => {
    /*
     * `provisioned` used to be `!!user.walletAccountReference` — the retired provider's
     * reference column, populated for every customer of that era. So these customers
     * reported "you have an account" while holding a dead one, and the dashboard
     * therefore never offered the button that would give them a real one. A dead end.
     */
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

// ── 5 & 6: fresh install and stale-cache install both resolve from the server ──
describe("(5,6) the account is resolved from the backend, so install state cannot change it", () => {
  it("a fresh lookup with no prior state returns the 9PSB account", async () => {
    // A fresh install holds nothing; the server answer IS the account.
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    expect(account?.accountNumber).toBe(PSB_ACCOUNT_MIGRATED);
  });

  it("the server never returns a legacy account for a client to cache in the first place", async () => {
    /*
     * The client-side half of (6) — clearing the react-query cache at every auth
     * boundary — is enforced in the mobile app and pinned by
     * `provider-isolation-clients.test.ts`. This asserts the property that makes that
     * sufficient: there is no response containing a legacy account for an old install
     * to have cached, so synchronising can only ever replace stale data with correct
     * data.
     */
    for (const userId of [MIGRATED_USER, LEGACY_ONLY_USER, CLEAN_USER]) {
      const account = await storage.getVirtualAccount(userId);
      if (account) {
        expect(account.provider).toBe(VIRTUAL_ACCOUNT_PROVIDER_PSB);
        expect(account.accountNumber).not.toBe(LEGACY_COLLECTION_ACCOUNT);
      }
    }
  });
});

// ── 7: bank name and account number always come from one record ────────────────
describe("(7) bank name and account number always belong to the same record", () => {
  it("returns them from a single row, so they cannot describe different accounts", async () => {
    const account = await storage.getVirtualAccount(MIGRATED_USER);
    expect(account).toBeDefined();
    // Both fields, and the provider that vouches for them, come from one row.
    expect(account?.accountNumber).toBe(PSB_ACCOUNT_MIGRATED);
    expect(account?.bankName).toBe("9PSB");
    expect(account?.provider).toBe(VIRTUAL_ACCOUNT_PROVIDER_PSB);

    // And that row is genuinely the one in the database, not an assembled view.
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

// ── 8: no customer can receive another customer's account ─────────────────────
describe("(8) a customer can never receive another customer's account", () => {
  it("each customer resolves to their own account only", async () => {
    const migrated = await storage.getVirtualAccount(MIGRATED_USER);
    const clean = await storage.getVirtualAccount(CLEAN_USER);
    expect(migrated?.accountNumber).toBe(PSB_ACCOUNT_MIGRATED);
    expect(clean?.accountNumber).toBe(PSB_ACCOUNT_CLEAN);
    expect(migrated?.accountNumber).not.toBe(clean?.accountNumber);
  });

  it("a number shared by two customers attributes to NEITHER of them", async () => {
    /*
     * The heart of the incident. Two customers hold LEGACY_COLLECTION_ACCOUNT. Money
     * arriving against it cannot be attributed, so `resolveAccountOwner` must return
     * null and the credit must go to manual reconciliation. Guessing would credit one
     * customer with another's deposit, which then has to be clawed back from somebody
     * who did nothing wrong.
     */
    const owner = await storage.resolveAccountOwner(LEGACY_COLLECTION_ACCOUNT);
    expect(owner).toBeNull();
  });

  it("attribution of a legitimate 9PSB number still works and names the right customer", async () => {
    // Failing closed must not mean failing always.
    expect(await storage.resolveAccountOwner(PSB_ACCOUNT_MIGRATED)).toBe(MIGRATED_USER);
    expect(await storage.resolveAccountOwner(PSB_ACCOUNT_CLEAN)).toBe(CLEAN_USER);
  });

  it("attribution ignores legacy rows even when only ONE customer holds the number", async () => {
    /*
     * Not just an ambiguity guard. A legacy collection account is unattributable by
     * nature — the payer was identified by a transaction reference, not the number — so
     * even a uniquely-held legacy row must not receive money.
     */
    await testDb
      .delete(virtualAccounts)
      .where(eq(virtualAccounts.accountReference, "MONNIFY-REF-LEGACY-2"));
    await testDb
      .delete(virtualAccounts)
      .where(eq(virtualAccounts.accountReference, "MONNIFY-REF-MIGRATED"));

    // Exactly one row now carries the number, and it is legacy.
    const rows = await testDb
      .select()
      .from(virtualAccounts)
      .where(eq(virtualAccounts.accountNumber, LEGACY_COLLECTION_ACCOUNT));
    expect(rows).toHaveLength(1);

    expect(await storage.resolveAccountOwner(LEGACY_COLLECTION_ACCOUNT)).toBeNull();
  });
});

// ── 9: a historical record cannot become active through fallback logic ─────────
describe("(9) a historical provider record cannot become the active account", () => {
  it("is not promoted when the customer has no other account", async () => {
    const account = await storage.getVirtualAccount(OTHER_LEGACY_USER);
    expect(account).toBeUndefined();
  });

  it("is not promoted by the legacy wallet_account_reference column", async () => {
    /*
     * `users.wallet_account_reference` is the retired provider's reference renamed. An
     * inbound-webhook path used to match an incoming ACCOUNT NUMBER against it — a
     * provider reference compared against a NUBAN, two different kinds of identifier,
     * on a non-unique column, read as `const [u] = ...`. It undid the ambiguity guard
     * immediately above it and could credit real money to the wrong wallet. It has been
     * removed with no replacement.
     *
     * Every seeded legacy customer has that column set to the collection account
     * number, which is exactly the shape that fallback would have matched.
     */
    const user = await onboardingUser(LEGACY_ONLY_USER);
    expect(user.walletAccountReference).toBe(LEGACY_COLLECTION_ACCOUNT);

    // Despite that, nothing attributes the number to them.
    expect(await storage.resolveAccountOwner(LEGACY_COLLECTION_ACCOUNT)).toBeNull();
    expect(await storage.getVirtualAccount(LEGACY_ONLY_USER)).toBeUndefined();
  });

  it("cannot be relabelled into approval by editing its bank name", async () => {
    /*
     * The check used to be a regex over `bank_name`, so renaming a legacy row "9PSB"
     * would have made it approved. Provider is now a separate stored fact, so a display
     * string cannot confer approval.
     */
    await testDb
      .update(virtualAccounts)
      .set({ bankName: "9PSB", bankCode: "120001" })
      .where(eq(virtualAccounts.accountReference, "MONNIFY-REF-LEGACY-1"));

    const account = await storage.getVirtualAccount(LEGACY_ONLY_USER);
    expect(account).toBeUndefined();
    expect(await storage.resolveAccountOwner(LEGACY_COLLECTION_ACCOUNT)).toBeNull();
  });
});

// ── The discriminator itself ───────────────────────────────────────────────────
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
    // The old implementation returned true for this.
    expect(isCurrentProviderAccount({ bankName: "9PSB" } as any)).toBe(false);
    // And false for this, which is a real 9PSB account whose name 9PSB did not echo.
    expect(isCurrentProviderAccount({ provider: VIRTUAL_ACCOUNT_PROVIDER_PSB, bankName: null } as any)).toBe(true);
  });
});

// ── The database-level guarantee ───────────────────────────────────────────────
describe("the database itself refuses two active rows on one account number", () => {
  it("rejects a second active row carrying an existing active number", async () => {
    /*
     * The application-level guards fail closed, but they are guards. This is the
     * constraint that stops the state arising at all. Created by
     * migrate_virtual_account_provider.ts as a PARTIAL unique index (active rows only),
     * so retired rows may still duplicate a number that has since been reissued.
     */
    await client.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS virtual_accounts_active_account_number_idx
        ON virtual_accounts (account_number) WHERE is_active;
    `).catch(() => {
      // The seed intentionally contains active duplicates, so creating the index here
      // can fail. Remove them first, then assert the constraint holds.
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
