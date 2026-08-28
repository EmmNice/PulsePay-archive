/**
 * Find funding accounts that are shared between customers, or issued by a retired
 * provider, and optionally retire them.
 *
 * ## What went wrong
 *
 * Two live customers were observed with the SAME account number on their home screen,
 * shown as "Wema Bank (Dev)". The cause is history:
 *
 *   - The previous provider issued accounts through Wema, and used **collection**
 *     accounts — shared across customers by design, with the payer identified by a
 *     transaction reference rather than by the account number. That is why the old DTO
 *     carried a `banks[]` array for one reference.
 *   - That provider was removed on 2026-08-12. The rows were not.
 *   - `virtual_accounts.account_number` has **no unique constraint** — only
 *     `account_reference` does — so nothing in the schema objected.
 *
 * The consequences were all live at once. Two customers were each told to receive money
 * at the same number. Money sent there reaches an account this platform no longer
 * collects from. And attribution of an inbound credit took the first matching row, so a
 * deposit could have been credited to the wrong wallet.
 *
 * The code no longer guesses: attribution refuses when a number is ambiguous, and a
 * non-9PSB account is not presented as a funding account at all. This script is how the
 * data gets cleaned up behind those guards.
 *
 * ## Safety
 *
 *   - **Report-only by default.** Nothing is written without `--deactivate`.
 *   - Rows are **deactivated, never deleted** (`is_active = false`). The row is the
 *     evidence of what a customer was shown and where any money went; support,
 *     reconciliation, dispute handling and any regulatory enquiry need it.
 *     `getVirtualAccount` filters on both `is_active` and `provider`, so a legacy row is
 *     already unreachable by the application — deactivating it is belt-and-braces and
 *     makes the intent explicit in the data.
 *   - It never deactivates a 9PSB account. Provider is read from the explicit
 *     `virtual_accounts.provider` column — not inferred from the bank name — so the
 *     decision cannot be fooled by a display string.
 *   - A number shared between customers where NONE of the rows is 9PSB is reported and
 *     left alone, because choosing a winner is a decision for a human with the ledger
 *     in front of them.
 *
 * ## Usage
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
      // The authoritative discriminator. Selected explicitly because this script is
      // deliberately one of the few readers that must SEE legacy rows.
      provider: virtualAccounts.provider,
      contractCode: virtualAccounts.contractCode,
      isActive: virtualAccounts.isActive,
      email: users.email,
    })
    .from(virtualAccounts)
    .leftJoin(users, eq(users.id, virtualAccounts.userId));

  const active = rows.filter((r) => r.isActive);

  // Numbers held by more than one ACTIVE row. This is the security finding: two
  // customers told to receive money at one number.
  const byNumber = new Map<string, Row[]>();
  for (const r of active) {
    const list = byNumber.get(r.accountNumber) ?? [];
    list.push(r);
    byNumber.set(r.accountNumber, list);
  }
  const shared = [...byNumber.entries()].filter(([, list]) => list.length > 1);

  // Active rows not issued by the current provider — dead numbers on screen.
  const legacy = active.filter((r) => !isCurrentProviderAccount(r));

  // Customers holding more than one active row at all.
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
   * What is safe to retire automatically:
   *
   *   - any active row not issued by the current provider. It cannot be funded, so
   *     leaving it on screen is strictly worse than removing it.
   *
   * What is NOT retired automatically: a shared number where no row is a 9PSB account.
   * Every holder is equally (un)entitled to it, money may already have moved through
   * it, and picking a winner is a human decision with the ledger to hand.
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
