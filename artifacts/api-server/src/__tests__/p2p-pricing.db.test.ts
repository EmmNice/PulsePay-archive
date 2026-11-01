/*
 * PulsePay-to-PulsePay pricing: admin-configured, separate from bank transfers, decided on the
 * server, counted per customer per window from the ledger.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });
vi.mock("../db", () => ({ get db() { return testDb; }, pool: {} }));
vi.mock("../db.js", () => ({ get db() { return testDb; }, pool: {} }));

const { applyP2PTransferFee, previewP2PTransferFee, quoteP2PTransferFee, p2pAllowanceWindow, loadP2PPricing, previewTransferFee } =
  await import("../pricing.js");
const { validateControlValue } = await import("../controls.js");
const { PLATFORM_FEE_TYPES } = await import("../limits.js");

const { users, wallets, transactions, bankControls } = schema;
let ada = 0;
let bola = 0;

async function setControl(key: string, value: string) {
  await testDb.insert(bankControls).values({ key, value } as never).onConflictDoUpdate({ target: bankControls.key, set: { value } });
}

async function send(walletId: number, at: Date, status = "completed") {
  await testDb.insert(transactions).values({
    fromWalletId: walletId, toWalletId: walletId === ada ? bola : ada, amount: "100.00", type: "transfer_out", status, createdAt: at,
  } as never);
}

beforeAll(async () => {
  const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "..", "..", "lib", "db", "package.json"));
  const kit = requireFromDb("drizzle-kit/api") as {
    generateDrizzleJson: (s: unknown) => unknown;
    generateMigration: (a: unknown, b: unknown) => Promise<string[]>;
  };
  for (const st of await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema))) await client.exec(st);
  for (const id of ["ada", "bola"]) await testDb.insert(users).values({ id, email: `${id}@x.co` } as never);
  ada = (await testDb.insert(wallets).values({ userId: "ada", balance: "1000.00" }).returning())[0]!.id;
  bola = (await testDb.insert(wallets).values({ userId: "bola", balance: "1000.00" }).returning())[0]!.id;
}, 120_000);

beforeEach(async () => {
  await client.exec("DELETE FROM transactions; DELETE FROM bank_controls;");
});

describe("the rule, as configuration", () => {
  it("defaults to completely free — today's behaviour, unchanged until an admin says otherwise", async () => {
    expect(await loadP2PPricing()).toEqual({ mode: "free", freePerDay: 5, feeAfterAllowance: 0, reset: "lagos_day" });
    for (let i = 0; i < 20; i++) await send(ada, new Date());
    const q = await applyP2PTransferFee(ada, testDb);
    expect(q).toMatchObject({ fee: 0, feeType: "free_unlimited", freeRemaining: null, summary: "PulsePay transfers are free." });
  });

  it("5 free a day, then the configured fee", async () => {
    await setControl("p2p_pricing_mode", "allowance");
    await setControl("p2p_free_daily_allowance", "5");
    await setControl("p2p_fee_after_allowance", "10");
    const results = [];
    for (let i = 0; i < 7; i++) {
      results.push(await applyP2PTransferFee(ada, testDb));
      await send(ada, new Date());
    }
    expect(results.map((r) => r.fee)).toEqual([0, 0, 0, 0, 0, 10, 10]);
    expect(results.map((r) => r.freeRemaining)).toEqual([4, 3, 2, 1, 0, 0, 0]);
    expect(results[5]!.summary).toContain("used your 5 free PulsePay transfers today");
  });

  it("0 free a day charges every transfer; 10 free a day allows ten", async () => {
    await setControl("p2p_pricing_mode", "allowance");
    await setControl("p2p_fee_after_allowance", "25");
    await setControl("p2p_free_daily_allowance", "0");
    expect((await applyP2PTransferFee(ada, testDb)).fee).toBe(25);

    await setControl("p2p_free_daily_allowance", "10");
    for (let i = 0; i < 9; i++) await send(ada, new Date());
    expect((await applyP2PTransferFee(ada, testDb)).fee).toBe(0);
    await send(ada, new Date());
    expect((await applyP2PTransferFee(ada, testDb)).fee).toBe(25);
  });

  it("switching back to free, or setting the fee to ₦0, makes it free at once — no code change", async () => {
    await setControl("p2p_pricing_mode", "allowance");
    await setControl("p2p_free_daily_allowance", "0");
    await setControl("p2p_fee_after_allowance", "10");
    expect((await applyP2PTransferFee(ada, testDb)).fee).toBe(10);
    await setControl("p2p_fee_after_allowance", "0");
    expect((await applyP2PTransferFee(ada, testDb)).fee).toBe(0);
    await setControl("p2p_fee_after_allowance", "10");
    await setControl("p2p_pricing_mode", "free");
    expect((await applyP2PTransferFee(ada, testDb)).fee).toBe(0);
  });
});

describe("counting", () => {
  beforeEach(async () => {
    await setControl("p2p_pricing_mode", "allowance");
    await setControl("p2p_free_daily_allowance", "2");
    await setControl("p2p_fee_after_allowance", "10");
  });

  it("is per customer", async () => {
    await send(ada, new Date());
    await send(ada, new Date());
    expect((await applyP2PTransferFee(ada, testDb)).fee).toBe(10);
    expect((await applyP2PTransferFee(bola, testDb)).fee).toBe(0);
  });

  it("counts only completed PulsePay sends — not failed ones, not fee rows, not received money", async () => {
    await send(ada, new Date(), "failed");
    await testDb.insert(transactions).values([
      { fromWalletId: ada, amount: "10.00", type: "p2p_transfer_fee", status: "completed" },
      { fromWalletId: bola, toWalletId: ada, amount: "50.00", type: "transfer_in", status: "completed" },
      { fromWalletId: ada, amount: "50.00", type: "bank_transfer", status: "completed" },
    ] as never);
    expect((await applyP2PTransferFee(ada, testDb)).usedInWindow).toBe(0);
  });

  it("resets at midnight, Lagos time — yesterday's sends do not count", async () => {
    const now = new Date("2026-10-02T09:00:00Z"); // 10:00 in Lagos
    await send(ada, new Date("2026-10-01T22:59:00Z")); // 23:59 Lagos, yesterday
    await send(ada, new Date("2026-10-01T23:30:00Z")); // 00:30 Lagos, today
    const q = await applyP2PTransferFee(ada, testDb, now);
    expect(q.usedInWindow).toBe(1);
    expect(q.resetsAt).toBe("2026-10-02T23:00:00.000Z"); // next Lagos midnight
  });

  it("or over a rolling 24 hours, if configured", async () => {
    await setControl("p2p_allowance_reset", "rolling_24h");
    const now = new Date("2026-10-02T09:00:00Z");
    await send(ada, new Date("2026-10-01T08:59:00Z")); // 24h01m ago
    await send(ada, new Date("2026-10-01T09:30:00Z")); // 23h30m ago
    const q = await applyP2PTransferFee(ada, testDb, now);
    expect(q.usedInWindow).toBe(1);
    expect(q.resetsAt).toBeNull();
    expect((await p2pAllowanceWindow("rolling_24h", now)).since.toISOString()).toBe("2026-10-01T09:00:00.000Z");
  });

  it("the preview and the charge agree", async () => {
    await send(ada, new Date());
    await send(ada, new Date());
    const preview = await previewP2PTransferFee(ada);
    const charge = await applyP2PTransferFee(ada, testDb);
    expect(preview).toEqual(charge);
  });
});

describe("separate from bank transfers", () => {
  it("bank-transfer pricing does not read the PulsePay rule", async () => {
    await testDb.insert(schema.adminPricingTiers).values({
      label: "Up to 10k", minAmount: "0", maxAmount: "9999.99", standardFee: "50.00", tokenFee: "10.00", isActive: true, sortOrder: 1,
    } as never);
    await setControl("p2p_pricing_mode", "allowance");
    await setControl("p2p_free_daily_allowance", "0");
    await setControl("p2p_fee_after_allowance", "999");
    const bank = await previewTransferFee("ada", 5000);
    expect(bank.fee).toBe(50);
  });
});

describe("validation of what an admin can save", () => {
  it("accepts the documented values and refuses anything else", () => {
    expect(validateControlValue("p2p_pricing_mode", "Allowance")).toEqual({ ok: true, value: "allowance" });
    expect(validateControlValue("p2p_pricing_mode", "cheap").ok).toBe(false);
    expect(validateControlValue("p2p_allowance_reset", "rolling_24h").ok).toBe(true);
    expect(validateControlValue("p2p_allowance_reset", "weekly").ok).toBe(false);
    expect(validateControlValue("p2p_free_daily_allowance", "5").ok).toBe(true);
    expect(validateControlValue("p2p_free_daily_allowance", "2.5").ok).toBe(false);
    expect(validateControlValue("p2p_free_daily_allowance", "-1").ok).toBe(false);
    expect(validateControlValue("p2p_fee_after_allowance", "10.50").ok).toBe(true);
    expect(validateControlValue("p2p_fee_after_allowance", "10.555").ok).toBe(false);
    expect(validateControlValue("p2p_fee_after_allowance", "5000").ok).toBe(false);
  });
});

describe("the transfer route charges it once, correctly", () => {
  const routes = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
  const start = routes.indexOf('app.post("/api/transfers/internal"');
  const route = routes.slice(start, routes.indexOf('app.get("/api/transfers/banks"', start));
  // The money movement lives in transfers/internalCore.ts, shared with scheduled transfers.
  const core = readFileSync(join(import.meta.dirname, "..", "transfers", "internalCore.ts"), "utf8");

  it("the route moves money only through the shared core", () => {
    expect(route).toContain("performInternalTransferTx(tx, {");
    expect(route).not.toMatch(/\.update\(wallets\)/);
  });

  it("decides the fee after the per-customer spend lock and before the debit", () => {
    const lock = core.indexOf("await assertSpendWithinLimits(tx");
    const fee = core.indexOf("const quote = await applyP2PTransferFee(senderWalletId, tx)");
    const debit = core.indexOf("${wallets.balance} - ${total.toFixed(2)}::numeric");
    expect(lock).toBeGreaterThan(-1);
    expect(fee).toBeGreaterThan(lock);
    expect(debit).toBeGreaterThan(fee);
  });

  it("the recipient receives the full amount; the fee is a separate sender row and revenue", () => {
    expect(core).toContain("${wallets.balance} + ${parsed.toFixed(2)}::numeric");
    expect(core).toContain("type: P2P_FEE_TRANSACTION_TYPE");
    expect(core).toContain("await tx.insert(platformRevenue).values({\n      type: P2P_FEE_TRANSACTION_TYPE,");
    expect(route).toContain("fee: p2pFee,");
    expect(route).toContain("total: p2pTotal,");
  });

  it("a fee row is a fee, not a second transfer: outside the daily limit, posted to income:fees", () => {
    expect(PLATFORM_FEE_TYPES).toContain("p2p_transfer_fee");
    const ledger = readFileSync(join(import.meta.dirname, "..", "migrate_double_entry_ledger.ts"), "utf8");
    expect(ledger).toContain('{ txnType: "p2p_transfer_fee", walletSide: "DEBIT", counterCode: "income:fees"');
  });

  it("nothing promises 'free' any more where it is now a setting", () => {
    expect(routes).not.toContain("it's instant and free");
  });
});

describe("quoteP2PTransferFee (pure)", () => {
  it("never charges a negative or fractional-kobo fee", () => {
    const q = quoteP2PTransferFee({ mode: "allowance", freePerDay: 0, feeAfterAllowance: 10.5, reset: "lagos_day" }, 3, null);
    expect(q.fee).toBe(10.5);
    expect(q.summary).toBe("PulsePay transfers cost ₦10.50 each.");
  });
});
