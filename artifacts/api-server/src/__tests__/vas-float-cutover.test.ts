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

const securityEvents: Array<{ type: string; details: string }> = [];
vi.mock("../securityTelemetry", () => ({
  logSecurityEvent: async (type: string, opts: any) => {
    securityEvents.push({ type, details: String(opts?.details ?? "") });
  },
}));

const { doubleEntryLedgerCommands, ledgerSeedCommands } = await import(
  "../migrate_double_entry_ledger.js"
);
const { VAS_PREPAID_DDL, recordVasTopup, recordProviderBalance } = await import(
  "../migrate_vas_prepaid.js"
);
const { cutoverPosture, openingCaptureEligibility, isProductionEvidence } = await import(
  "../vas/providerCutover.js"
);
const { captureOpeningPosition, openingPositionReference, findPinnedOpeningPosition } = await import(
  "../vas/openingPosition.js"
);
const { PROVIDER_FLOAT_EVIDENCE, mayCaptureOpeningPositionAutomatically, floatEvidenceReport } =
  await import("../vas/providerFloatEvidence.js");
const { reconcileVtpassPrepaid } = await import("../vas/vtpassReconciliation.js");

const BASE_DDL = `
  CREATE TABLE wallets (
    id serial PRIMARY KEY, user_id text NOT NULL,
    balance numeric(10,2) NOT NULL DEFAULT 0.00, currency text NOT NULL DEFAULT 'NGN'
  );
  CREATE TABLE transactions (
    id serial PRIMARY KEY, from_wallet_id integer, to_wallet_id integer,
    amount numeric(10,2) NOT NULL, type text NOT NULL,
    status text NOT NULL DEFAULT 'completed', note text,
    created_at timestamp DEFAULT now(), gateway_transaction_reference text,
    available_balance_before numeric(12,2), available_balance_after numeric(12,2),
    direction text, bill_provider text, refund_status text
  );
  CREATE TABLE platform_revenue (
    id serial PRIMARY KEY, type text NOT NULL,
    amount numeric(10,2) NOT NULL, wholesale_cost numeric(10,2), net_margin numeric(10,2),
    reference_id text, description text, created_at timestamp DEFAULT now()
  );
`;

const q = {
  async query(text: string, params?: unknown[]) {
    const r = await client.query(text, (params ?? []) as any[]);
    return { rows: r.rows as any[] };
  },
};

async function applyAll() {
  for (const cmd of doubleEntryLedgerCommands()) await client.exec(cmd);
  for (const cmd of ledgerSeedCommands()) await client.exec(cmd);
  for (const cmd of VAS_PREPAID_DDL) await client.exec(cmd);
}

const LIVE_ENV = { PROVIDER_ENV: "live" } as NodeJS.ProcessEnv;
const SANDBOX_ENV = {} as NodeJS.ProcessEnv;

async function balanceOf(code: string): Promise<number> {
  const r = await client.query<{ m: string }>(
    `SELECT COALESCE(b.balance_minor, 0)::bigint AS m
       FROM ledger_accounts a LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      WHERE a.code = $1`,
    [code],
  );
  return Number(r.rows[0]?.m ?? 0);
}

async function snapshotAt(balanceMinor: number, takenAt: string, environment = "live") {
  await client.query(
    `INSERT INTO vas_provider_balance_snapshot
       (provider, balance_minor, source, environment, taken_at)
     VALUES ('vtpass', $1::bigint, 'GET /api/balance', $2, $3::timestamptz)`,
    [String(balanceMinor), environment, takenAt],
  );
}

async function openingRows(): Promise<any[]> {
  const r = await client.query(
    `SELECT * FROM vas_provider_topup WHERE source = 'OPENING_POSITION' ORDER BY id`,
  );
  return r.rows as any[];
}

beforeAll(async () => {
  await client.exec(BASE_DDL);
  await applyAll();
});

beforeEach(async () => {
  securityEvents.length = 0;
  await client.exec(`
    DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions;
    DROP TRIGGER IF EXISTS transactions_post_to_ledger_after_update ON transactions;
    DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
    DROP TRIGGER IF EXISTS ledger_transactions_append_only ON ledger_transactions;
    TRUNCATE ledger_entries, ledger_transactions, ledger_account_balances RESTART IDENTITY;
    TRUNCATE ledger_skipped_transactions;
    TRUNCATE vas_provider_balance_snapshot RESTART IDENTITY;
    TRUNCATE vas_provider_topup RESTART IDENTITY;
    DELETE FROM ledger_accounts;
    DELETE FROM platform_revenue;
    DELETE FROM transactions;
    DELETE FROM wallets;
  `);
  await applyAll();
});

describe("resolving the cutover posture", () => {
  it("is production only when the declaration and the host agree", () => {
    const p = cutoverPosture("vtpass", LIVE_ENV);
    expect(p.declared).toBe("live");
    expect(p.effective).toBe("live");
    expect(p.productionAuthoritative).toBe(true);
    expect(p.host).toBe("https://vtpass.com");
  });

  it("treats an undeclared deployment as sandbox", () => {
    const p = cutoverPosture("vtpass", SANDBOX_ENV);
    expect(p.effective).toBe("sandbox");
    expect(p.productionAuthoritative).toBe(false);
    expect(p.host).toBe("https://sandbox.vtpass.com");
  });

  it("believes the HOST, not the declaration, when they contradict", () => {
    const p = cutoverPosture("vtpass", {
      PROVIDER_ENV: "live",
      VTPASS_BASE_URL: "https://sandbox.vtpass.com",
    } as NodeJS.ProcessEnv);
    expect(p.declared).toBe("live");
    expect(p.effective).toBe("sandbox");
    expect(p.mismatched).toBe(true);
    expect(p.productionAuthoritative).toBe(false);
  });

  it("refuses to promote real production data from an undeclared deployment", () => {
    const p = cutoverPosture("vtpass", {
      VTPASS_BASE_URL: "https://vtpass.com",
    } as NodeJS.ProcessEnv);
    expect(p.effective).toBe("unknown");
    expect(p.productionAuthoritative).toBe(false);
    expect(p.reason).toMatch(/has not declared itself/i);
    expect(p.reason).toMatch(/PROVIDER_ENV=live/);
  });

  it("will not guess for a provider whose host cannot reveal its environment", () => {
    expect(cutoverPosture("flutterwave", LIVE_ENV).effective).toBe("unknown");
    expect(cutoverPosture("psb", LIVE_ENV).effective).toBe("unknown");
  });

  it("admits exactly one environment as production evidence", () => {
    expect(isProductionEvidence("live")).toBe(true);
    expect(isProductionEvidence("sandbox")).toBe(false);
    expect(isProductionEvidence("unknown")).toBe(false);
    expect(isProductionEvidence(null)).toBe(false);
    expect(isProductionEvidence(undefined)).toBe(false);
  });
});

describe("the provider float evidence registry", () => {
  it("licenses VTpass and blocks the floats nobody reports", () => {
    expect(PROVIDER_FLOAT_EVIDENCE.vtpass!.verdict).toBe("AUTHORITATIVE_BALANCE");
    expect(PROVIDER_FLOAT_EVIDENCE.vtpass!.endpoint).toBe("GET /api/balance");
    expect(PROVIDER_FLOAT_EVIDENCE.psb!.verdict).toBe("BLOCKED");
    expect(PROVIDER_FLOAT_EVIDENCE.swerv!.verdict).toBe("BLOCKED");
  });

  it("blocks 9PSB for the right reason — per-customer balances are not our float", () => {
    const psb = mayCaptureOpeningPositionAutomatically("psb");
    expect(psb.allowed).toBe(false);
    expect(psb.reason).toMatch(/CUSTOMER balances, not our operating position/i);
    expect(PROVIDER_FLOAT_EVIDENCE.psb!.endpointsChecked?.length).toBeGreaterThan(0);
  });

  it("refuses an unknown provider rather than defaulting it", () => {
    const r = mayCaptureOpeningPositionAutomatically("some-new-provider");
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/not a recorded provider float/i);
  });

  it("reports the split so the blocked floats are never silently omitted", () => {
    const report = floatEvidenceReport();
    expect(report.reconcilable).toEqual(["vtpass"]);
    expect(report.blocked).toContain("psb");
    expect(report.blocked).toContain("swerv");
  });
});

describe("eligibility to capture", () => {
  it("permits VTpass in a declared-live deployment", () => {
    const e = openingCaptureEligibility("vtpass", LIVE_ENV);
    expect(e.eligible).toBe(true);
    expect(e.blockedBy).toBe("NONE");
  });

  it("refuses VTpass in sandbox, naming the configuration as the cause", () => {
    const e = openingCaptureEligibility("vtpass", SANDBOX_ENV);
    expect(e.eligible).toBe(false);
    expect(e.blockedBy).toBe("NOT_PRODUCTION");
  });

  it("refuses 9PSB even when fully declared live, because no configuration can fix it", () => {
    const e = openingCaptureEligibility("psb", LIVE_ENV);
    expect(e.eligible).toBe(false);
    expect(e.blockedBy).toBe("NO_PROVIDER_EVIDENCE");
  });
});

describe("capturing the opening position", () => {
  it("pins the provider's own figure and journals it against equity", async () => {
    const r = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      providerResponse: { endpoint: "GET /api/balance", balance: 50000 },
      env: LIVE_ENV,
    });

    expect(r.status).toBe("CAPTURED");
    expect(r.openingMinor).toBe(5_000_000);
    expect(r.environment).toBe("live");
    expect(r.reference).toBe("OPENING:vtpass:live");

    expect(await balanceOf("asset:vas_prepaid")).toBe(5_000_000);
    expect(await balanceOf("equity:opening_balance")).toBe(5_000_000);
    expect(await balanceOf("cash:operating:bank")).toBe(0);

    const tb = await client.query<{ d: string }>(`
      SELECT COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END), 0)::bigint AS d
        FROM ledger_entries`);
    expect(Number(tb.rows[0]!.d)).toBe(0);
  });

  it("stores the evidence — the raw reply, its digest, the host and the environment", async () => {
    const response = { endpoint: "GET /api/balance", balance: 50000, code: "000" };
    await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      providerResponse: response,
      env: LIVE_ENV,
    });

    const rows = await openingRows();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.environment).toBe("live");
    expect(row.declared_environment).toBe("live");
    expect(row.provider_host).toBe("https://vtpass.com");
    expect(row.recorded_by).toBe("system:cutover");
    expect(row.captured_at).not.toBeNull();
    expect(row.provider_response).toMatchObject({ balance: 50000 });

    const { createHash } = await import("node:crypto");
    expect(row.evidence_digest).toBe(
      createHash("sha256").update(JSON.stringify(response)).digest("hex"),
    );
  });

  it("writes the sandbox-to-production transition to the security trail", async () => {
    await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      env: LIVE_ENV,
    });
    const event = securityEvents.find((e) => e.type === "vas_float_cutover_captured");
    expect(event).toBeDefined();
    expect(event!.details).toMatch(/5000000 kobo/);
    expect(event!.details).toMatch(/not entered by an operator and not derived/i);
  });
});

describe("idempotency", () => {
  it("is a no-op on the second pass, and does not double the journal", async () => {
    const first = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      env: LIVE_ENV,
    });
    const second = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      env: LIVE_ENV,
    });

    expect(first.status).toBe("CAPTURED");
    expect(second.status).toBe("ALREADY_PINNED");
    expect(await openingRows()).toHaveLength(1);
    expect(await balanceOf("asset:vas_prepaid")).toBe(5_000_000);
  });

  it("stays a no-op even when the balance has MOVED since the first capture", async () => {
    await captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV });
    const later = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 9_999_999,
      env: LIVE_ENV,
    });

    expect(later.status).toBe("ALREADY_PINNED");
    const rows = await openingRows();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.amount_minor)).toBe(5_000_000);
  });

  it("survives concurrent passes — N replicas produce ONE opening position", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV }),
      ),
    );

    expect(await openingRows()).toHaveLength(1);
    expect(results.filter((r) => r.status === "CAPTURED")).toHaveLength(1);
    expect(await balanceOf("asset:vas_prepaid")).toBe(5_000_000);
  });

  it("refuses a SECOND opening position entered under a different reference", async () => {
    await captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV });

    const manual = await recordVasTopup({
      provider: "vtpass",
      amountMinor: 7_000_000,
      providerReference: "MANUALLY-TYPED-OPENING",
      source: "OPENING_POSITION",
      occurredAt: new Date(),
      recordedBy: "staff-1",
      environment: "live",
    });

    expect(manual.ok).toBe(false);
    if (!manual.ok) expect(manual.reason).toMatch(/already exists|one starting point/i);
    expect(await openingRows()).toHaveLength(1);
    expect(await balanceOf("asset:vas_prepaid")).toBe(5_000_000);
  });
});

describe("the sandbox boundary", () => {
  it("captures NOTHING in a sandbox deployment, however healthy the balance", async () => {
    const r = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      env: SANDBOX_ENV,
    });

    expect(r.status).toBe("BLOCKED");
    expect(r.reason).toMatch(/never used as the production opening position/i);
    expect(await openingRows()).toHaveLength(0);
    expect(await balanceOf("asset:vas_prepaid")).toBe(0);
    expect(securityEvents.find((e) => e.type === "vas_float_cutover_captured")).toBeUndefined();
  });

  it("captures nothing when the declaration says live but the host is sandbox", async () => {
    const r = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      env: { PROVIDER_ENV: "live", VTPASS_BASE_URL: "https://sandbox.vtpass.com" } as NodeJS.ProcessEnv,
    });
    expect(r.status).toBe("BLOCKED");
    expect(await openingRows()).toHaveLength(0);
  });

  it("refuses to supplement a sandbox opening position with a production one", async () => {
    const sandboxPin = await recordVasTopup({
      provider: "vtpass",
      amountMinor: 100_000,
      providerReference: "OPENING:vtpass:sandbox",
      source: "OPENING_POSITION",
      occurredAt: new Date(),
      recordedBy: "system:cutover",
      environment: "sandbox",
    });
    expect(sandboxPin.ok).toBe(true);

    const r = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      env: LIVE_ENV,
    });

    expect(r.status).toBe("CONFLICTING");
    expect(r.reason).toMatch(/journal has no environment dimension/i);
    expect(await openingRows()).toHaveLength(1);
    expect(await balanceOf("asset:vas_prepaid")).toBe(100_000);
  });

  it("never captures a figure the provider did not give us", async () => {
    for (const balance of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = await captureOpeningPosition({
        provider: "vtpass",
        balanceMinor: balance as number | null,
        env: LIVE_ENV,
      });
      expect(r.status).toBe("NO_BALANCE");
    }
    expect(await openingRows()).toHaveLength(0);
  });

  it("refuses a negative provider balance rather than clamping it to zero", async () => {
    const r = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: -250_000,
      env: LIVE_ENV,
    });
    expect(r.status).toBe("BLOCKED");
    expect(r.reason).toMatch(/NEGATIVE balance/i);
    expect(await openingRows()).toHaveLength(0);
  });

  it("refuses a BLOCKED provider even with a perfectly good balance in hand", async () => {
    const r = await captureOpeningPosition({
      provider: "psb",
      balanceMinor: 12_000_000,
      env: LIVE_ENV,
    });
    expect(r.status).toBe("BLOCKED");
    expect(r.reason).toMatch(/pooled-float balance/i);
    expect(await openingRows()).toHaveLength(0);
  });
});

describe("a float that is empty at cutover", () => {
  it("pins zero, so a later top-up is not mistaken for the opening position", async () => {
    const first = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 0,
      env: LIVE_ENV,
    });
    expect(first.status).toBe("CAPTURED");
    expect(first.openingMinor).toBe(0);

    expect(await balanceOf("asset:vas_prepaid")).toBe(0);
    expect(await balanceOf("equity:opening_balance")).toBe(0);

    const later = await captureOpeningPosition({
      provider: "vtpass",
      balanceMinor: 3_000_000,
      env: LIVE_ENV,
    });
    expect(later.status).toBe("ALREADY_PINNED");
    const rows = await openingRows();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.amount_minor)).toBe(0);
  });

  it("still refuses a zero-kobo ordinary top-up", async () => {
    const r = await recordVasTopup({
      provider: "vtpass",
      amountMinor: 0,
      providerReference: "ZERO-TRANSFER",
      source: "MANUAL_BANK_TRANSFER",
      occurredAt: new Date(),
      recordedBy: "staff-1",
    });
    expect(r.ok).toBe(false);
  });
});

describe("reconciling after the cutover", () => {
  it("reaches RECONCILED with no vends: opening position equals the provider's balance", async () => {
    await captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV });
    await recordProviderBalance({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      source: "GET /api/balance",
      environment: "live",
    });

    const r = await reconcileVtpassPrepaid(q, "live");
    expect(r.environment).toBe("live");
    expect(r.openingPositionPinned).toBe(true);
    expect(r.openingPositionMinor).toBe(5_000_000);
    expect(r.unexplainedDeltaMinor).toBe(0);
    expect(r.status).toBe("RECONCILED");
  });

  it("will not anchor a production reconciliation on a sandbox snapshot", async () => {
    await captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV });
    await recordProviderBalance({
      provider: "vtpass",
      balanceMinor: 99_999_999,
      source: "GET /api/balance",
      environment: "sandbox",
    });

    const r = await reconcileVtpassPrepaid(q, "live");
    expect(r.status).toBe("NO_PROVIDER_ANCHOR");
    expect(r.providerBalanceMinor).toBeNull();
    expect(r.reason).toMatch(/for the "live" environment/i);
  });

  it("reports foreign-environment top-ups instead of netting them off", async () => {
    await captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV });
    await recordVasTopup({
      provider: "vtpass",
      amountMinor: 250_000,
      providerReference: "SANDBOX-TEST-TRANSFER",
      source: "MANUAL_BANK_TRANSFER",
      occurredAt: new Date(),
      recordedBy: "staff-1",
      environment: "sandbox",
    });
    await recordProviderBalance({
      provider: "vtpass",
      balanceMinor: 5_000_000,
      source: "GET /api/balance",
      environment: "live",
    });

    const r = await reconcileVtpassPrepaid(q, "live");
    expect(r.status).toBe("ENVIRONMENT_MIX");
    expect(r.foreignEnvironmentTopupMinor).toBe(250_000);
    expect(r.foreignEnvironmentTopupCount).toBe(1);
    expect(r.recordedTopupMinor).toBe(0);
    expect(r.reason).toMatch(/NOT netted off/i);
  });

  it("detects a float rise nobody attested, and creates no entry for it", async () => {
    await captureOpeningPosition({ provider: "vtpass", balanceMinor: 1_000_000, env: LIVE_ENV });
    await snapshotAt(1_000_000, "2026-09-14T10:00:00.000Z");
    await snapshotAt(1_500_000, "2026-09-14T11:00:00.000Z");

    const r = await reconcileVtpassPrepaid(q, "live");
    expect(r.unattestedIncrease).not.toBeNull();
    expect(r.unattestedIncrease!.minor).toBe(500_000);
    expect(r.unattestedIncrease!.attestedInWindowMinor).toBe(0);

    const topups = await client.query(
      `SELECT count(*)::int AS n FROM vas_provider_topup WHERE source <> 'OPENING_POSITION'`,
    );
    expect(Number((topups.rows[0] as any).n)).toBe(0);
  });

  it("does not report an increase that an attested top-up explains", async () => {
    await captureOpeningPosition({ provider: "vtpass", balanceMinor: 1_000_000, env: LIVE_ENV });
    await snapshotAt(1_000_000, "2026-09-14T10:00:00.000Z");
    await recordVasTopup({
      provider: "vtpass",
      amountMinor: 500_000,
      providerReference: "NIBSS-REF-88231",
      source: "MANUAL_BANK_TRANSFER",
      occurredAt: new Date("2026-09-14T10:30:00.000Z"),
      recordedBy: "staff-1",
      environment: "live",
    });
    await snapshotAt(1_500_000, "2026-09-14T11:00:00.000Z");

    const r = await reconcileVtpassPrepaid(q, "live");
    expect(r.unattestedIncrease).toBeNull();
    expect(r.recordedTopupMinor).toBe(500_000);
  });

  it("attributes a top-up to the window the money MOVED in, not the one it was typed in", async () => {
    await captureOpeningPosition({ provider: "vtpass", balanceMinor: 1_000_000, env: LIVE_ENV });
    await snapshotAt(1_000_000, "2026-09-14T10:00:00.000Z");
    await snapshotAt(1_500_000, "2026-09-14T11:00:00.000Z");

    await recordVasTopup({
      provider: "vtpass",
      amountMinor: 500_000,
      providerReference: "NIBSS-REF-LATE-ENTRY",
      source: "MANUAL_BANK_TRANSFER",
      occurredAt: new Date("2026-09-14T10:30:00.000Z"),
      recordedBy: "staff-1",
      environment: "live",
    });

    const r = await reconcileVtpassPrepaid(q, "live");
    expect(r.unattestedIncrease).toBeNull();
  });
});

describe("finding what is already pinned", () => {
  it("returns null when the cutover has not happened", async () => {
    expect(await findPinnedOpeningPosition("vtpass")).toBeNull();
  });

  it("names the environment and the recorder of an existing pin", async () => {
    await captureOpeningPosition({ provider: "vtpass", balanceMinor: 5_000_000, env: LIVE_ENV });
    const pinned = await findPinnedOpeningPosition("vtpass");
    expect(pinned).not.toBeNull();
    expect(pinned!.amountMinor).toBe(5_000_000);
    expect(pinned!.environment).toBe("live");
    expect(pinned!.recordedBy).toBe("system:cutover");
    expect(pinned!.reference).toBe(openingPositionReference("vtpass", "live"));
  });
});
