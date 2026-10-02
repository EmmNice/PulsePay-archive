/*
 * Auto Fund is for LOCKED vaults only.
 *
 * Proved on full-schema Postgres at the one service every caller goes through (the Vault screen's
 * route, and anything Fin hands off to), so no client can start a schedule on a Flexible vault:
 *
 *   locked vault              → a schedule can be created
 *   flexible vault            → refused, nothing written (no schedule, no history version)
 *   existing flexible schedule → left running: still pausable, resumable, editable and cancellable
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

const { createAutoFundSchedule, setAutoFundStatus, updateAutoFundSchedule } = await import(
  "../vault/autoFundConfig.js"
);
const { FLEXIBLE_VAULT_AUTOFUND_MESSAGE } = await import("../vault/autoFundPolicy.js");
const { users, wallets, vaultSavings, vaultAutoFundSchedules, vaultAutoFundConfigVersions } = schema;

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

async function vault(name: string, lock: { isLocked: boolean; lockUntil: Date | null }) {
  const [v] = await testDb
    .insert(vaultSavings)
    .values({ userId: "saver", walletId, name, targetAmount: "200000.00", savedAmount: "0.00", ...lock } as never)
    .returning();
  return v!;
}

const create = (vaultId: number) =>
  createAutoFundSchedule({
    userId: "saver",
    vaultId,
    walletId,
    amountKobo: 500_000,
    cadence: { frequency: "weekly", executionDay: 5, executionHour: 9, executionMinute: 0 },
    changedBy: "customer",
  });

const schedulesFor = (vaultId: number) =>
  testDb.select().from(vaultAutoFundSchedules).where(eq(vaultAutoFundSchedules.vaultId, vaultId));
const versionsFor = (vaultId: number) =>
  testDb.select().from(vaultAutoFundConfigVersions).where(eq(vaultAutoFundConfigVersions.vaultId, vaultId));

describe("Auto Fund is for locked vaults only", () => {
  it("creates a schedule on a LOCKED vault", async () => {
    const v = await vault("Rent (locked)", { isLocked: true, lockUntil: new Date(Date.now() + 90 * DAY) });
    const s = await create(v.id);
    expect(s).toMatchObject({ vaultId: v.id, status: "active", amountKobo: 500_000 });
    expect(await versionsFor(v.id)).toHaveLength(1);
  });

  it("refuses a FLEXIBLE vault with a 409 and writes nothing", async () => {
    const v = await vault("Rent (flexible)", { isLocked: false, lockUntil: null });
    await expect(create(v.id)).rejects.toMatchObject({
      message: FLEXIBLE_VAULT_AUTOFUND_MESSAGE,
      status: 409,
    });
    expect(await schedulesFor(v.id)).toHaveLength(0);
    expect(await versionsFor(v.id)).toHaveLength(0);
  });

  it("leaves a schedule that already existed on a flexible vault running and manageable", async () => {
    const v = await vault("Old flexible", { isLocked: false, lockUntil: null });
    // As it would be in production: set up before Auto Fund became locked-only.
    const [legacy] = await testDb
      .insert(vaultAutoFundSchedules)
      .values({
        vaultId: v.id,
        userId: "saver",
        walletId,
        amountKobo: 200_000,
        frequency: "monthly",
        executionDay: 1,
        executionHour: 8,
        executionMinute: 0,
        startDate: new Date(),
        status: "active",
        nextRunAt: new Date(Date.now() + DAY),
      } as never)
      .returning();

    const base = { userId: "saver", scheduleId: legacy!.id, changedBy: "customer" as const };
    expect((await setAutoFundStatus({ ...base, action: "pause" })).status).toBe("paused");
    expect((await setAutoFundStatus({ ...base, action: "resume" })).status).toBe("active");
    expect((await updateAutoFundSchedule({ ...base, amountKobo: 300_000 })).amountKobo).toBe(300_000);
    expect((await setAutoFundStatus({ ...base, action: "cancel" })).status).toBe("cancelled");

    // Once stopped, a NEW one cannot be started on it.
    await expect(create(v.id)).rejects.toMatchObject({ message: FLEXIBLE_VAULT_AUTOFUND_MESSAGE });
  });
});
