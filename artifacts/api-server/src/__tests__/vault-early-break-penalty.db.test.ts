/*
 * Reported: "I cancelled my vault before the date and the 2.5% wasn't taken."
 *
 * Proves the whole path on full-schema Postgres — quote → withdraw → settle — for every case the
 * rule distinguishes, so the answer to "is the penalty charged?" comes from the money, not the copy:
 *
 *   locked, before its unlock date  → 2.5% charged: payout row, wallet net, penalty row, revenue
 *   locked, after its unlock date   → no penalty (the lock has matured)
 *   flexible (no lock — the default)→ no penalty, as the create screen promises
 *   withdrawal cancelled in the hold → nothing charged, full principal back in the vault
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });
const pool = { query: async (t: string, p?: unknown[]) => client.query(t, p as never[]) };
vi.mock("../db", () => ({ get db() { return testDb; }, pool }));
vi.mock("../db.js", () => ({ get db() { return testDb; }, pool }));
vi.mock("../email", async (orig) => ({ ...(await orig<Record<string, unknown>>()), sendEmail: async () => ({ ok: true }) }));

const { storage } = await import("../storage.js");
const { settleOnePayout } = await import("../vault/settle.js");
const { users, wallets, vaultSavings, vaultPayouts, transactions, platformRevenue } = schema;

const DAY = 86_400_000;
let walletId = 0;

beforeAll(async () => {
  const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "..", "..", "lib", "db", "package.json"));
  const kit = requireFromDb("drizzle-kit/api") as {
    generateDrizzleJson: (s: unknown) => unknown;
    generateMigration: (a: unknown, b: unknown) => Promise<string[]>;
  };
  for (const st of await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema))) await client.exec(st);
  await testDb.insert(users).values({ id: "saver", email: "saver@x.co", firstName: "Saver" } as never);
  walletId = (await testDb.insert(wallets).values({ userId: "saver", balance: "0.00" }).returning())[0]!.id;
}, 120_000);

async function vault(name: string, saved: string, lock: { isLocked: boolean; lockUntil: Date | null }) {
  const [v] = await testDb
    .insert(vaultSavings)
    .values({ userId: "saver", walletId, name, targetAmount: "20000.00", savedAmount: saved, ...lock } as never)
    .returning();
  return v!;
}

const walletBalance = async () => Number((await testDb.select().from(wallets).where(eq(wallets.id, walletId)))[0]!.balance);

/** Withdraw, then settle as if the 30-minute hold had passed. */
async function withdrawAndSettle(vaultId: number) {
  const before = await walletBalance();
  const { penalty, payout, payoutRecord } = await storage.withdrawFromVault(vaultId, "saver");
  // As if the 30-minute hold had passed.
  await settleOnePayout(payoutRecord.id, { now: new Date(Date.now() + 31 * 60_000) });
  const [settled] = await testDb.select().from(vaultPayouts).where(eq(vaultPayouts.id, payoutRecord.id));
  const penaltyRows = await testDb.select().from(transactions).where(eq(transactions.type, "vault_break_penalty"));
  const revenue = await testDb.select().from(platformRevenue).where(eq(platformRevenue.type, "vault_break_penalty"));
  return { penalty, payout, settled: settled!, gained: (await walletBalance()) - before, penaltyRows, revenue };
}

describe("early-break penalty, end to end", () => {
  it("a LOCKED vault withdrawn before its unlock date is charged 2.5%", async () => {
    const v = await vault("Rent (locked)", "6000.00", { isLocked: true, lockUntil: new Date(Date.now() + 30 * DAY) });
    const r = await withdrawAndSettle(v.id);
    expect(r.penalty).toBe(150);
    expect(r.payout).toBe(5850);
    expect(r.settled).toMatchObject({ status: "credited", grossAmount: "6000.00", penaltyAmount: "150.00", netAmount: "5850.00" });
    expect(r.gained).toBeCloseTo(5850, 2);
    expect(r.penaltyRows.filter((t) => Number(t.amount) === 150)).toHaveLength(1);
    expect(r.revenue.reduce((s, x) => s + Number(x.amount), 0)).toBeCloseTo(150, 2);
  });

  it("a locked vault withdrawn AFTER its unlock date is not charged", async () => {
    const v = await vault("Matured", "6000.00", { isLocked: true, lockUntil: new Date(Date.now() - DAY) });
    const r = await withdrawAndSettle(v.id);
    expect(r.penalty).toBe(0);
    expect(r.gained).toBeCloseTo(6000, 2);
  });

  it("a FLEXIBLE vault (no lock — the create screen's default) is never charged", async () => {
    const v = await vault("Rent (flexible)", "6000.00", { isLocked: false, lockUntil: null });
    const r = await withdrawAndSettle(v.id);
    expect(r.penalty).toBe(0);
    expect(r.settled.penaltyAmount).toBe("0.00");
    expect(r.gained).toBeCloseTo(6000, 2);
  });

  it("cancelling during the hold charges nothing and restores the full principal", async () => {
    const v = await vault("Changed mind", "6000.00", { isLocked: true, lockUntil: new Date(Date.now() + 30 * DAY) });
    const before = await walletBalance();
    const { penalty, payoutRecord } = await storage.withdrawFromVault(v.id, "saver");
    expect(penalty).toBe(150);
    await storage.cancelVaultPayout(payoutRecord.id, { userId: "saver", cancelledBy: "customer" });
    const [restored] = await testDb.select().from(vaultSavings).where(eq(vaultSavings.id, v.id));
    expect(restored!.savedAmount).toBe("6000.00");
    expect(restored!.isBroken).toBe(false);
    expect(restored!.isLocked).toBe(true);
    expect(await walletBalance()).toBeCloseTo(before, 2);
  });
});
