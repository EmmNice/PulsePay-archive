/**
 * One active account number belongs to exactly one customer, and PostgreSQL is what
 * guarantees it.
 *
 * ## The incident
 *
 * Two different customers — one with ₦500, one with ₦19,000 — were both shown account
 * number 9098115792 at "Wema Bank (Dev)". The number came from Monnify, a provider that
 * had refused to onboard the platform and had been replaced by 9PSB. Monnify issued
 * *collection* accounts: one number shared across many payers, distinguished by a
 * transaction reference rather than by the account number. When the integration was
 * removed its rows stayed, active, and kept being served.
 *
 * ## Why these tests are database tests
 *
 * The first round of fixes was application-level: scope every read by provider, refuse
 * to attribute an ambiguous number. All correct, and all bypassable — a new code path,
 * a script, a manual insert, or a race between two concurrent provisionings would put a
 * duplicate row in the table and no application check would ever have run.
 *
 * The requirement is that the DATABASE refuses. That can only be proved by asking a real
 * PostgreSQL to accept the bad row and watching it say no, so every test here runs
 * against PGlite with the real schema DDL, and several deliberately bypass the
 * application entirely and INSERT straight into the table.
 *
 * Twelve named cases, grouped by the question they answer.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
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

const { storage } = await import("../storage");
const {
  classifyVirtualAccountConflict,
  VirtualAccountConflictError,
} = await import("../virtualAccountIntegrity");
const { enforceAccountUniqueness } = await import("../migrate_account_uniqueness.js");
const { creditQuarantineCommands } = await import("../migrate_credit_quarantine.js");
const { VIRTUAL_ACCOUNT_PROVIDER_PSB, VIRTUAL_ACCOUNT_PROVIDER_LEGACY } = schema;

/** Customer A, who keeps the number. */
const CUSTOMER_A = "user-a";
/** Customer B, who must be refused it. */
const CUSTOMER_B = "user-b";
const CUSTOMER_C = "user-c";

/** The number from the incident. */
const CONTESTED_NUMBER = "9098115792";
const A_NUMBER = "1100072516";
const B_NUMBER = "1100040229";

/**
 * The table as the schema declares it, WITHOUT the unique indexes.
 *
 * They are added per-test by running the migration, because half of what is under test
 * is the migration's own behaviour: what it does when duplicates already exist, and
 * whether the index ends up present. Baking them into the DDL would assume the answer.
 */
const BASE_DDL = `
  CREATE TABLE users (
    id varchar PRIMARY KEY,
    email text,
    first_name text,
    last_name text,
    kyc_tier integer DEFAULT 0,
    onboarding_step text DEFAULT 'COMPLETE',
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
`;

/** A row inserted straight into the table, bypassing every application check. */
async function rawInsert(opts: {
  userId: string;
  reference: string;
  accountNumber: string;
  provider?: string;
  isActive?: boolean;
  bankName?: string;
}): Promise<void> {
  await client.query(
    `INSERT INTO virtual_accounts
       (user_id, account_reference, account_name, account_number, bank_name, provider, is_active)
     VALUES ($1, $2, 'TEST NAME', $3, $4, $5, $6)`,
    [
      opts.userId,
      opts.reference,
      opts.accountNumber,
      opts.bankName ?? "9PSB",
      opts.provider ?? VIRTUAL_ACCOUNT_PROVIDER_PSB,
      opts.isActive ?? true,
    ],
  );
}

/** Run the enforcement migration against the test database. */
function migrate() {
  return enforceAccountUniqueness({
    query: (sql: string, params?: unknown[]) =>
      client.query(sql, params as any[]) as Promise<{ rows: any[] }>,
  });
}

async function indexExists(name: string): Promise<boolean> {
  const r = await client.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'virtual_accounts' AND indexname = $1`,
    [name],
  );
  return r.rows.length > 0;
}

async function activeRowsFor(accountNumber: string): Promise<number> {
  const r = await client.query<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM virtual_accounts WHERE account_number = $1 AND is_active`,
    [accountNumber],
  );
  // COUNT is a bigint: a string from node-postgres, a number from PGlite.
  return Number(r.rows[0].n);
}

beforeAll(async () => {
  await client.exec(BASE_DDL);
  for (const sql of creditQuarantineCommands()) {
    await client.exec(sql);
  }
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  // Indexes dropped too: each test decides whether they exist by choosing to migrate.
  await client.exec(`
    DROP INDEX IF EXISTS virtual_accounts_active_account_number_idx;
    DROP INDEX IF EXISTS virtual_accounts_active_user_idx;
    DELETE FROM inbound_credit_quarantine;
    DELETE FROM virtual_accounts;
    DELETE FROM users;
    INSERT INTO users (id, email, first_name, last_name, kyc_tier) VALUES
      ('${CUSTOMER_A}', 'a@example.com', 'Ada',   'Obi',   1),
      ('${CUSTOMER_B}', 'b@example.com', 'Musa',  'Bello', 1),
      ('${CUSTOMER_C}', 'c@example.com', 'Ngozi', 'Eze',   1);
  `);
  vi.restoreAllMocks();
});

// ═══════════════════════════════════════════════════════════════════════════════
// 1–4. The database refuses. Not the application.
// ═══════════════════════════════════════════════════════════════════════════════
describe("PostgreSQL is the final enforcement layer", () => {
  it("1. refuses a second ACTIVE row on one account number, even on a raw INSERT that skips every application check", async () => {
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: CONTESTED_NUMBER });
    await migrate();

    /*
     * Deliberately a raw INSERT. If this test went through `storage.createVirtualAccount`
     * it would prove only that the application's own catch works, which is the thing that
     * was already true and still let the incident happen. Going straight at the table is
     * the whole point: there is no code path, present or future, through which a second
     * live claim on this number can be written.
     */
    await expect(
      rawInsert({ userId: CUSTOMER_B, reference: "REF-B", accountNumber: CONTESTED_NUMBER }),
    ).rejects.toThrow();

    expect(await activeRowsFor(CONTESTED_NUMBER)).toBe(1);
    const owner = await storage.resolveAccountOwner(CONTESTED_NUMBER);
    expect(owner).toBe(CUSTOMER_A);
  });

  it("2. refuses a second ACTIVE account for the same customer — one person, one account", async () => {
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: A_NUMBER });
    await migrate();

    /*
     * A different number, so the account-number index cannot catch this. That is exactly
     * why the second index exists: provisioning retries, the adopt-by-BVN path and the
     * admin repair tool each legitimately carry a NEW number, so without this a customer
     * accumulates live rows and which one they are shown depends on the query plan.
     */
    await expect(
      rawInsert({ userId: CUSTOMER_A, reference: "REF-A2", accountNumber: B_NUMBER }),
    ).rejects.toThrow();

    const r = await client.query<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM virtual_accounts WHERE user_id = $1 AND is_active`,
      [CUSTOMER_A],
    );
    expect(Number(r.rows[0].n)).toBe(1);
  });

  it("3. still allows a RETIRED row to share a number with the live one, so history is never deleted to reuse a number", async () => {
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-LIVE", accountNumber: CONTESTED_NUMBER });
    await migrate();

    /*
     * Both indexes are partial on `is_active`. A total unique constraint would be the
     * wrong rule: a legacy row is a financial record — it is what a customer was shown
     * and where money may have been sent — so reconciliation, disputes and audit all
     * still need it, and a number may legitimately be reissued later.
     */
    await rawInsert({
      userId: CUSTOMER_B,
      reference: "REF-RETIRED",
      accountNumber: CONTESTED_NUMBER,
      provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY,
      isActive: false,
      bankName: "Wema Bank (Dev)",
    });
    // A retired account for the same CUSTOMER is allowed too.
    await rawInsert({
      userId: CUSTOMER_A,
      reference: "REF-OLD-OWN",
      accountNumber: "9999999999",
      isActive: false,
    });

    const total = await client.query<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM virtual_accounts`,
    );
    expect(Number(total.rows[0].n)).toBe(3);
    expect(await activeRowsFor(CONTESTED_NUMBER)).toBe(1);
  });

  it("4. concurrency: two customers provisioned the same number at the same instant — one succeeds, one is rejected", async () => {
    await migrate();

    /*
     * A REAL race, not a sequential simulation: both inserts are started before either is
     * awaited, so they are in flight together and the database arbitrates.
     *
     * This is the case the advisory lock in `provisionPsbWallet` cannot cover — it is
     * keyed `psb-wallet:<userId>`, so it serialises attempts for ONE customer and does
     * nothing when two DIFFERENT customers are handed the same NUBAN. Which is the case
     * that matters, because it is the one where money reaches the wrong person.
     */
    const attempts = await Promise.allSettled([
      storage.createVirtualAccount({
        userId: CUSTOMER_A,
        accountReference: "REF-RACE-A",
        accountName: "PP / ADA OBI",
        accountNumber: CONTESTED_NUMBER,
        bankName: "9PSB",
        bankCode: "120001",
        provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
      }),
      storage.createVirtualAccount({
        userId: CUSTOMER_B,
        accountReference: "REF-RACE-B",
        accountName: "PP / MUSA BELLO",
        accountNumber: CONTESTED_NUMBER,
        bankName: "9PSB",
        bankCode: "120001",
        provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
      }),
    ]);

    const fulfilled = attempts.filter((a) => a.status === "fulfilled");
    const rejected = attempts.filter((a) => a.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // The loser gets the typed collision, not a raw driver error.
    const err = (rejected[0] as PromiseRejectedResult).reason;
    expect(err).toBeInstanceOf(VirtualAccountConflictError);
    expect(err.code).toBe("ACCOUNT_NUMBER_COLLISION");

    // And exactly one customer holds it afterwards.
    expect(await activeRowsFor(CONTESTED_NUMBER)).toBe(1);
    const owner = await storage.resolveAccountOwner(CONTESTED_NUMBER);
    expect([CUSTOMER_A, CUSTOMER_B]).toContain(owner);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 5–7. Provisioning never reuses, never overwrites, never substitutes.
// ═══════════════════════════════════════════════════════════════════════════════
describe("provisioning refuses a taken number instead of reusing it", () => {
  it("5. never attaches an existing account number to a new customer, and leaves the original owner untouched", async () => {
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: CONTESTED_NUMBER });
    await migrate();

    await expect(
      storage.createVirtualAccount({
        userId: CUSTOMER_B,
        accountReference: "REF-B",
        accountName: "PP / MUSA BELLO",
        accountNumber: CONTESTED_NUMBER,
        bankName: "9PSB",
        bankCode: "120001",
        provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
      }),
    ).rejects.toBeInstanceOf(VirtualAccountConflictError);

    /*
     * The four things that must NOT have happened, checked individually because each was
     * a plausible "fix" somebody might reach for and every one of them gives one customer
     * a claim on money intended for another: attach it to B as well, overwrite A's row,
     * deactivate A's row to make room, or hand B some other number.
     */
    expect(await storage.getVirtualAccount(CUSTOMER_B)).toBeUndefined();
    const a = await storage.getVirtualAccount(CUSTOMER_A);
    expect(a?.accountNumber).toBe(CONTESTED_NUMBER);
    expect(a?.isActive).toBe(true);
    expect(a?.userId).toBe(CUSTOMER_A);
    expect(await activeRowsFor(CONTESTED_NUMBER)).toBe(1);
  });

  it("6. classifies WHICH rule the database enforced, so a benign double-tap is never mistaken for a collision", async () => {
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: A_NUMBER });
    await migrate();

    // Same number, different customer → the dangerous case.
    const collision = await storage
      .createVirtualAccount({
        userId: CUSTOMER_B,
        accountReference: "REF-B",
        accountName: "PP / MUSA BELLO",
        accountNumber: A_NUMBER,
        bankName: "9PSB",
        provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
      })
      .catch((e) => e);
    expect(collision.kind).toBe("account_number_taken");

    /*
     * Same customer, different number → benign. Two concurrent provisioning attempts for
     * one person, or a customer double-tapping. It returns THEIR account rather than
     * raising, because from their point of view provisioning succeeded.
     *
     * Collapsing these two into one catch is the mistake this guards against: whichever
     * way it went, it would either page somebody for a double-tap, or — far worse — treat
     * a real cross-customer collision as "already provisioned" and hand out somebody
     * else's number.
     */
    const benign = await storage.createVirtualAccount({
      userId: CUSTOMER_A,
      accountReference: "REF-A-RETRY",
      accountName: "PP / ADA OBI",
      accountNumber: B_NUMBER,
      bankName: "9PSB",
      provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
    });
    expect(benign.accountNumber).toBe(A_NUMBER); // theirs, not the discarded new one
    expect(benign.userId).toBe(CUSTOMER_A);
  });

  it("7. reads the constraint from SQLSTATE and the index name, not from message wording", () => {
    /*
     * Driver message text is not a stable interface, and this classification decides
     * whether money can be attached to a customer. Unit-level because the point is what
     * the classifier does with shapes a driver might produce — including a wrapped one,
     * since Drizzle and node-postgres both nest the original in `cause`.
     */
    expect(
      classifyVirtualAccountConflict({
        code: "23505",
        constraint: "virtual_accounts_active_account_number_idx",
      }),
    ).toBe("account_number_taken");

    expect(
      classifyVirtualAccountConflict({
        cause: { code: "23505", constraint: "virtual_accounts_active_user_idx" },
      }),
    ).toBe("user_already_has_account");

    // The index name absent entirely: Postgres still names the column in `detail`.
    expect(
      classifyVirtualAccountConflict({
        code: "23505",
        detail: "Key (account_number)=(9098115792) already exists.",
      }),
    ).toBe("account_number_taken");

    // A uniqueness failure we cannot place must NOT be guessed at as benign.
    expect(classifyVirtualAccountConflict({ code: "23505" })).toBe("unknown_constraint");

    /*
     * And a failure that is not about uniqueness at all returns null so it propagates
     * untouched. Reporting a dropped connection as a customer-facing "account conflict"
     * would send support chasing a collision that never happened.
     */
    expect(classifyVirtualAccountConflict({ code: "08006", message: "connection terminated" })).toBeNull();
    expect(classifyVirtualAccountConflict(new Error("boom"))).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 8–10. The migration: audit, resolve what is safe, enforce, and admit failure.
// ═══════════════════════════════════════════════════════════════════════════════
describe("the migration stages itself: audit, then resolve, then enforce", () => {
  it("8. retires the retired provider's duplicate rows and THEN creates the index", async () => {
    /*
     * The production shape of the incident: the migrated customer holds both a real 9PSB
     * account and the leftover Wema collection row, and a second customer holds the same
     * collection row. A migration that went straight to CREATE UNIQUE INDEX would fail
     * here and leave the constraint absent — which is what happened.
     */
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-PSB-A", accountNumber: A_NUMBER });
    await rawInsert({
      userId: CUSTOMER_A,
      reference: "REF-LEGACY-A",
      accountNumber: CONTESTED_NUMBER,
      provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY,
      bankName: "Wema Bank (Dev)",
    });
    await rawInsert({
      userId: CUSTOMER_B,
      reference: "REF-LEGACY-B",
      accountNumber: CONTESTED_NUMBER,
      provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY,
      bankName: "Wema Bank (Dev)",
    });

    const result = await migrate();

    // It saw the problem before acting on it.
    expect(result.before.numbers).toHaveLength(1);
    expect(result.before.numbers[0].accountNumber).toBe(CONTESTED_NUMBER);
    expect(result.before.numbers[0].userCount).toBe(2);
    expect(result.before.users.map((u) => u.userId)).toContain(CUSTOMER_A);

    // It resolved it, and the constraint now exists.
    expect(result.after.numbers).toHaveLength(0);
    expect(result.after.users).toHaveLength(0);
    expect(result.enforced.accountNumber).toBe(true);
    expect(result.enforced.user).toBe(true);
    expect(await indexExists("virtual_accounts_active_account_number_idx")).toBe(true);
    expect(await indexExists("virtual_accounts_active_user_idx")).toBe(true);

    /*
     * The DEFINITIONS, not just the names — the same two properties
     * `verify-migrations.mjs` asserts against a live server and
     * `accounts:verify-uniqueness` asserts against production.
     *
     * Presence alone is not enough. A non-unique index of the same name would satisfy a
     * name check while enforcing nothing at all, and a TOTAL unique index would be a
     * different and wrong constraint — it would block reissuing a number whose retired row
     * is being kept as financial evidence.
     */
    const defs = await client.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'virtual_accounts'
        AND indexname IN ('virtual_accounts_active_account_number_idx', 'virtual_accounts_active_user_idx')`,
    );
    expect(defs.rows).toHaveLength(2);
    for (const row of defs.rows) {
      expect(row.indexdef).toContain("CREATE UNIQUE INDEX");
      expect(row.indexdef).toMatch(/WHERE .*is_active/);
    }

    /*
     * Nothing was deleted, and the real account survived. Both legacy rows were retired
     * rather than one being kept: a collection account shared by design is not addressable
     * to one person, so leaving either live would leave a number nobody can be said to own.
     */
    const all = await client.query<{ n: number | string }>(`SELECT COUNT(*) AS n FROM virtual_accounts`);
    expect(Number(all.rows[0].n)).toBe(3);
    expect(await activeRowsFor(CONTESTED_NUMBER)).toBe(0);
    expect((await storage.getVirtualAccount(CUSTOMER_A))?.accountNumber).toBe(A_NUMBER);
    expect(await storage.getVirtualAccount(CUSTOMER_B)).toBeUndefined();
  });

  it("9. never resolves a conflict between two CURRENT-provider rows — it reports it and admits the constraint is missing", async () => {
    /*
     * Two live 9PSB rows on one number. A migration cannot know which customer should
     * keep it — money has probably already moved against it — so guessing is the one
     * thing it must not do. It reports, leaves both rows exactly as they are, and says
     * plainly that enforcement is not in place.
     */
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: CONTESTED_NUMBER });
    await rawInsert({ userId: CUSTOMER_B, reference: "REF-B", accountNumber: CONTESTED_NUMBER });

    const result = await migrate();

    expect(result.retired.sharedNumber).toBe(0);
    expect(result.retired.supersededByCurrentProvider).toBe(0);
    expect(result.retired.olderLegacyRow).toBe(0);
    expect(result.after.numbers).toHaveLength(1);
    expect(result.after.numbers[0].currentProviderRows).toBe(2);

    // The honest answer: not enforced.
    expect(result.enforced.accountNumber).toBe(false);
    expect(await indexExists("virtual_accounts_active_account_number_idx")).toBe(false);

    // Both rows untouched — a human decides, and attribution refuses meanwhile.
    expect(await activeRowsFor(CONTESTED_NUMBER)).toBe(2);
    expect(await storage.resolveAccountOwner(CONTESTED_NUMBER)).toBeNull();
  });

  it("10. is idempotent, and re-running it on a clean database changes nothing", async () => {
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: A_NUMBER });
    await rawInsert({
      userId: CUSTOMER_B,
      reference: "REF-LEGACY-B",
      accountNumber: CONTESTED_NUMBER,
      provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY,
    });

    const first = await migrate();
    const second = await migrate();
    const third = await migrate();

    expect(second.retired).toEqual({
      sharedNumber: 0,
      supersededByCurrentProvider: 0,
      olderLegacyRow: 0,
    });
    expect(third.enforced).toEqual({ accountNumber: true, user: true });
    expect(first.enforced).toEqual({ accountNumber: true, user: true });

    /*
     * A single legacy row that duplicates nothing is left ALONE. This migration enforces
     * uniqueness; retiring the retired provider's remaining accounts is a separate,
     * human-reviewed decision (`accounts:audit --deactivate`), and quietly doing it here
     * would be a data change nobody asked for.
     */
    const legacy = await client.query<{ is_active: boolean }>(
      `SELECT is_active FROM virtual_accounts WHERE account_reference = 'REF-LEGACY-B'`,
    );
    expect(legacy.rows[0].is_active).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 11–12. Money that cannot be attributed is held, not dropped.
// ═══════════════════════════════════════════════════════════════════════════════
describe("an unattributable inbound credit is quarantined", () => {
  it("11. records the confirmed amount, the destination number, the sender and WHY it could not be attributed", async () => {
    /*
     * Seeded WITHOUT migrating first, because the index this change adds is precisely
     * what makes this state impossible going forward. The state still has to be handled:
     * every database that had the defect already contains rows like these, and they
     * survive because the migration refuses to guess which customer keeps the number.
     */
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: CONTESTED_NUMBER });
    await rawInsert({ userId: CUSTOMER_B, reference: "REF-B", accountNumber: CONTESTED_NUMBER });

    /*
     * Two active rows on the contested number, so attribution must refuse — and must say
     * that it refused because the number is AMBIGUOUS, not because it is unknown. The two
     * send an operator to different work: one is a duplicate to adjudicate, the other is
     * a payment to a number we do not recognise at all.
     */
    const ambiguous = await storage.describeAccountOwner(CONTESTED_NUMBER);
    expect(ambiguous.userId).toBeNull();
    expect(ambiguous.ambiguous).toBe(true);

    const held = await storage.quarantineInboundCredit({
      provider: "psb",
      providerRef: "NIP-REF-001",
      eventKind: "bank_credit",
      amount: 19000,
      accountNumber: CONTESTED_NUMBER,
      reason: "ambiguous_account",
      senderName: "GODSON EMEKA",
      senderAccountNumber: "0123456789",
      senderBank: "GTBank",
    });
    expect(held.firstTime).toBe(true);

    const [row] = await storage.listQuarantinedCredits();
    expect(row.amount).toBe("19000.00");
    expect(row.accountNumber).toBe(CONTESTED_NUMBER);
    expect(row.reason).toBe("ambiguous_account");
    expect(row.senderName).toBe("GODSON EMEKA");
    expect(row.status).toBe("open");
    // Nothing was credited to anybody — this is a suspense record, not a ledger entry.
    expect(row.creditedUserId).toBeNull();

    // A number nobody holds is a different reason, on the same queue.
    const unknown = await storage.describeAccountOwner("0000000000");
    expect(unknown.userId).toBeNull();
    expect(unknown.ambiguous).toBe(false);
  });

  it("12. a redelivery of the same stuck credit increments one row rather than opening a second one an operator could pay twice", async () => {
    const first = await storage.quarantineInboundCredit({
      provider: "psb",
      providerRef: "NIP-REF-002",
      amount: 500,
      accountNumber: CONTESTED_NUMBER,
      reason: "no_active_account",
      senderName: "FAN ADEYEMI",
    });
    expect(first.firstTime).toBe(true);

    /*
     * A failed webhook releases its idempotency ref on purpose, so provider retries stay
     * a working recovery path — which means an unattributable credit arrives again and
     * again. `firstTime` is what stops the critical alert firing on every retry and
     * training whoever is on call to ignore it.
     */
    const second = await storage.quarantineInboundCredit({
      provider: "psb",
      providerRef: "NIP-REF-002",
      amount: 500,
      accountNumber: CONTESTED_NUMBER,
      reason: "no_active_account",
    });
    expect(second.firstTime).toBe(false);
    expect(second.id).toBe(first.id);

    const open = await storage.listQuarantinedCredits();
    expect(open).toHaveLength(1);
    expect(open[0].attempts).toBe(2);

    // Resolving it records who decided and what they decided.
    const resolved = await storage.resolveQuarantinedCredit({
      id: first.id,
      status: "resolved",
      resolvedBy: CUSTOMER_C,
      resolutionNote: "Matched to Ada Obi against the 9PSB statement; credited manually.",
      creditedUserId: CUSTOMER_A,
    });
    expect(resolved?.status).toBe("resolved");
    expect(resolved?.creditedUserId).toBe(CUSTOMER_A);
    expect(await storage.listQuarantinedCredits()).toHaveLength(0);

    /*
     * The critical part: a redelivery arriving AFTER resolution must not open a fresh
     * open row. If it did, the next operator would see an unresolved credit with no
     * resolution note and pay the same money out a second time.
     */
    const afterResolution = await storage.quarantineInboundCredit({
      provider: "psb",
      providerRef: "NIP-REF-002",
      amount: 500,
      accountNumber: CONTESTED_NUMBER,
      reason: "no_active_account",
    });
    expect(afterResolution.id).toBe(first.id);
    expect(afterResolution.firstTime).toBe(false);
    expect(await storage.listQuarantinedCredits()).toHaveLength(0);

    const stillResolved = await storage.listQuarantinedCredits({ status: "resolved" });
    expect(stillResolved).toHaveLength(1);
    // And the retry did not overwrite the human's record of what was done.
    expect(stillResolved[0].resolutionNote).toContain("credited manually");
    expect(stillResolved[0].attempts).toBe(3);

    // A second attempt to close it is refused — two admins cannot both resolve one row.
    const again = await storage.resolveQuarantinedCredit({
      id: first.id,
      status: "rejected",
      resolvedBy: CUSTOMER_C,
      resolutionNote: "trying to close it twice",
    });
    expect(again).toBeUndefined();
  });
});
