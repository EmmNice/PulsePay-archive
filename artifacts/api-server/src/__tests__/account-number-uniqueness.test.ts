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

const CUSTOMER_A = "user-a";
const CUSTOMER_B = "user-b";
const CUSTOMER_C = "user-c";

const CONTESTED_NUMBER = "9098115792";
const A_NUMBER = "1100072516";
const B_NUMBER = "1100040229";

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

describe("PostgreSQL is the final enforcement layer", () => {
  it("1. refuses a second ACTIVE row on one account number, even on a raw INSERT that skips every application check", async () => {
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: CONTESTED_NUMBER });
    await migrate();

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

    await rawInsert({
      userId: CUSTOMER_B,
      reference: "REF-RETIRED",
      accountNumber: CONTESTED_NUMBER,
      provider: VIRTUAL_ACCOUNT_PROVIDER_LEGACY,
      isActive: false,
      bankName: "Wema Bank (Dev)",
    });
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

    const err = (rejected[0] as PromiseRejectedResult).reason;
    expect(err).toBeInstanceOf(VirtualAccountConflictError);
    expect(err.code).toBe("ACCOUNT_NUMBER_COLLISION");

    expect(await activeRowsFor(CONTESTED_NUMBER)).toBe(1);
    const owner = await storage.resolveAccountOwner(CONTESTED_NUMBER);
    expect([CUSTOMER_A, CUSTOMER_B]).toContain(owner);
  });
});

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

    const benign = await storage.createVirtualAccount({
      userId: CUSTOMER_A,
      accountReference: "REF-A-RETRY",
      accountName: "PP / ADA OBI",
      accountNumber: B_NUMBER,
      bankName: "9PSB",
      provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
    });
    expect(benign.accountNumber).toBe(A_NUMBER);
    expect(benign.userId).toBe(CUSTOMER_A);
  });

  it("7. reads the constraint from SQLSTATE and the index name, not from message wording", () => {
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

    expect(
      classifyVirtualAccountConflict({
        code: "23505",
        detail: "Key (account_number)=(9098115792) already exists.",
      }),
    ).toBe("account_number_taken");

    expect(classifyVirtualAccountConflict({ code: "23505" })).toBe("unknown_constraint");

    expect(classifyVirtualAccountConflict({ code: "08006", message: "connection terminated" })).toBeNull();
    expect(classifyVirtualAccountConflict(new Error("boom"))).toBeNull();
  });
});

describe("the migration stages itself: audit, then resolve, then enforce", () => {
  it("8. retires the retired provider's duplicate rows and THEN creates the index", async () => {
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

    expect(result.before.numbers).toHaveLength(1);
    expect(result.before.numbers[0].accountNumber).toBe(CONTESTED_NUMBER);
    expect(result.before.numbers[0].userCount).toBe(2);
    expect(result.before.users.map((u) => u.userId)).toContain(CUSTOMER_A);

    expect(result.after.numbers).toHaveLength(0);
    expect(result.after.users).toHaveLength(0);
    expect(result.enforced.accountNumber).toBe(true);
    expect(result.enforced.user).toBe(true);
    expect(await indexExists("virtual_accounts_active_account_number_idx")).toBe(true);
    expect(await indexExists("virtual_accounts_active_user_idx")).toBe(true);

    const defs = await client.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'virtual_accounts'
        AND indexname IN ('virtual_accounts_active_account_number_idx', 'virtual_accounts_active_user_idx')`,
    );
    expect(defs.rows).toHaveLength(2);
    for (const row of defs.rows) {
      expect(row.indexdef).toContain("CREATE UNIQUE INDEX");
      expect(row.indexdef).toMatch(/WHERE .*is_active/);
    }

    const all = await client.query<{ n: number | string }>(`SELECT COUNT(*) AS n FROM virtual_accounts`);
    expect(Number(all.rows[0].n)).toBe(3);
    expect(await activeRowsFor(CONTESTED_NUMBER)).toBe(0);
    expect((await storage.getVirtualAccount(CUSTOMER_A))?.accountNumber).toBe(A_NUMBER);
    expect(await storage.getVirtualAccount(CUSTOMER_B)).toBeUndefined();
  });

  it("9. never resolves a conflict between two CURRENT-provider rows — it reports it and admits the constraint is missing", async () => {
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: CONTESTED_NUMBER });
    await rawInsert({ userId: CUSTOMER_B, reference: "REF-B", accountNumber: CONTESTED_NUMBER });

    const result = await migrate();

    expect(result.retired.sharedNumber).toBe(0);
    expect(result.retired.supersededByCurrentProvider).toBe(0);
    expect(result.retired.olderLegacyRow).toBe(0);
    expect(result.after.numbers).toHaveLength(1);
    expect(result.after.numbers[0].currentProviderRows).toBe(2);

    expect(result.enforced.accountNumber).toBe(false);
    expect(await indexExists("virtual_accounts_active_account_number_idx")).toBe(false);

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

    const legacy = await client.query<{ is_active: boolean }>(
      `SELECT is_active FROM virtual_accounts WHERE account_reference = 'REF-LEGACY-B'`,
    );
    expect(legacy.rows[0].is_active).toBe(true);
  });
});

describe("an unattributable inbound credit is quarantined", () => {
  it("11. records the confirmed amount, the destination number, the sender and WHY it could not be attributed", async () => {
    await rawInsert({ userId: CUSTOMER_A, reference: "REF-A", accountNumber: CONTESTED_NUMBER });
    await rawInsert({ userId: CUSTOMER_B, reference: "REF-B", accountNumber: CONTESTED_NUMBER });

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
    expect(row.creditedUserId).toBeNull();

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
    expect(stillResolved[0].resolutionNote).toContain("credited manually");
    expect(stillResolved[0].attempts).toBe(3);

    const again = await storage.resolveQuarantinedCredit({
      id: first.id,
      status: "rejected",
      resolvedBy: CUSTOMER_C,
      resolutionNote: "trying to close it twice",
    });
    expect(again).toBeUndefined();
  });
});
