/**
 * Find funding accounts shared between customers or issued by a retired provider, and optionally
 * retire them.
 *
 * The previous provider issued shared Wema collection accounts, and
 * `virtual_accounts.account_number` has no unique constraint (only `account_reference` does).
 * Report-only unless `--deactivate`. Rows are deactivated, never deleted, because they are evidence
 * for support, reconciliation and regulatory enquiries. 9PSB rows, identified by the `provider`
 * column, are never deactivated, and a shared number with no 9PSB row is left for a human.
 *
 *     pnpm --filter @workspace/api-server exec tsx scripts/audit-virtual-accounts.ts
 *     ... --deactivate      # retire legacy and safely-resolvable duplicate rows
 *     ... --json            # machine-readable
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../src/db";
import { users, virtualAccounts } from "@workspace/db";
import { isCurrentProviderAccount } from "../src/onboarding";

interface Row {
  id: number;
  userId: string;
  accountNumber: string;
  bankName: string;
  bankCode: string | null;
  provider: string;
  contractCode: string | null;
  isActive: boolean;
  email: string | null;
}

async function main() {
  const apply = process.argv.includes("--deactivate");
  const asJson = process.argv.includes("--json");

  const rows: Row[] = await db
    .select({
      id: virtualAccounts.id,
      userId: virtualAccounts.userId,
      accountNumber: virtualAccounts.accountNumber,
      bankName: virtualAccounts.bankName,
      bankCode: virtualAccounts.bankCode,
      // The authoritative discriminator; this script must see legacy rows.
      provider: virtualAccounts.provider,
      contractCode: virtualAccounts.contractCode,
      isActive: virtualAccounts.isActive,
      email: users.email,
    })
    .from(virtualAccounts)
    .leftJoin(users, eq(users.id, virtualAccounts.userId));

  const active = rows.filter((r) => r.isActive);

  // Numbers held by more than one active row: two customers told to receive money at one number.
  const byNumber = new Map<string, Row[]>();
  for (const r of active) {
    const list = byNumber.get(r.accountNumber) ?? [];
    list.push(r);
    byNumber.set(r.accountNumber, list);
  }
  const shared = [...byNumber.entries()].filter(([, list]) => list.length > 1);

  // Active rows not issued by the current provider, which cannot be funded.
  const legacy = active.filter((r) => !isCurrentProviderAccount(r));

  const byUser = new Map<string, Row[]>();
  for (const r of active) {
    const list = byUser.get(r.userId) ?? [];
    list.push(r);
    byUser.set(r.userId, list);
  }
  const multi = [...byUser.entries()].filter(([, list]) => list.length > 1);

  if (asJson) {
    console.log(JSON.stringify({ shared, legacy, multipleActivePerUser: multi }, null, 2));
    return;
  }

  console.log(`[audit-virtual-accounts] ${rows.length} row(s), ${active.length} active.\n`);

  console.log(`SHARED NUMBERS (security issue): ${shared.length}`);
  for (const [number, list] of shared) {
    console.log(`  ${number}`);
    for (const r of list) {
      console.log(
        `      row ${r.id}  user ${r.userId}  ${r.bankName}` +
        `${isCurrentProviderAccount(r) ? "  <- current provider" : ""}` +
        `  ${r.email ?? ""}`,
      );
    }
  }

  console.log(`\nLEGACY PROVIDER, still active: ${legacy.length}`);
  for (const r of legacy) {
    console.log(`  row ${r.id}  user ${r.userId}  ${r.accountNumber}  ${r.bankName}  ${r.email ?? ""}`);
  }

  console.log(`\nCUSTOMERS WITH >1 ACTIVE ACCOUNT: ${multi.length}`);
  for (const [userId, list] of multi) {
    console.log(`  user ${userId}: ${list.map((r) => `${r.accountNumber} (${r.bankName})`).join(", ")}`);
  }

  /*
   * Active rows from a retired provider are safe to retire. A shared number with no 9PSB row is
   * not: money may have moved through it, so it needs a human with the ledger.
   */
  const retirable = legacy.map((r) => r.id);
  const needsHuman = shared.filter(([, list]) => !list.some((r) => isCurrentProviderAccount(r)));

  console.log(`\nSafe to retire automatically: ${retirable.length} row(s)`);
  if (needsHuman.length) {
    console.log(
      `Needs a human: ${needsHuman.length} shared number(s) where no row is a 9PSB account.\n` +
      "  Every holder has equal claim and money may already have moved through it —\n" +
      "  reconcile against the ledger before deactivating either side.",
    );
  }

  if (!apply) {
    console.log("\nReport only. Re-run with --deactivate to retire the safe rows.");
    return;
  }

  if (retirable.length === 0) {
    console.log("\nNothing to retire.");
    return;
  }

  await db
    .update(virtualAccounts)
    .set({ isActive: false })
    .where(and(inArray(virtualAccounts.id, retirable), eq(virtualAccounts.isActive, true)));

  console.log(`\nDeactivated ${retirable.length} legacy row(s). The rows are kept as evidence.`);
  console.log(
    "Affected customers now have no funding account and will be offered one:\n" +
    "  POST /api/admin/users/<userId>/virtual-account/repair   (super-admin)\n" +
    "or they can tap the prompt on their own home screen.",
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[audit-virtual-accounts] Fatal:", err);
    process.exit(1);
  });
